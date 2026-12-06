import os
import cv2
import time
import threading
import json
import torch
from flask import Flask, request, jsonify, Response
from flask_cors import CORS
from ultralytics import YOLO
from deep_sort_realtime.deepsort_tracker import DeepSort
import numpy as np

app = Flask(__name__)
CORS(app)

# Configuration
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_FOLDER = os.path.join(BASE_DIR, 'uploads')
if not os.path.exists(UPLOAD_FOLDER):
    os.makedirs(UPLOAD_FOLDER)

app.config['UPLOAD_FOLDER'] = UPLOAD_FOLDER

# Global state
processing_active = False
processing_thread = None
uploaded_media_type = None
processing_session_id = 0
current_stats = {
    "peopleCount": 0,
    "instantCount": 0,
    "uniqueCount": 0,
    "harmfulObjectCount": 0,
    "harmfulObjectLabels": [],
    "frameVersion": 0,
    "threshold": 50,
    "riskLevel": "safe",
    "counting": False,
    "mediaType": None,
    "processingSeconds": 0,
    "countMode": "head+grid-density",
    "gridRows": 6,
    "gridCols": 8,
    "occupiedCells": 0,
    "occupancyRatio": 0.0,
    "estimatedCapacity": 96,
    "densityEstimate": 0,
    "harmfulDetectionEnabled": True,
    "fireDetected": False,
    "fireConfidence": 0.0,
    "blurDetected": False,
    "blurScore": 0.0,
    "headBoxes": [],
    "harmfulBoxes": [],
    "videoOpenError": "",
    "timestamp": time.strftime("%H:%M:%S"),
    "trendData": [],
    "logs": [],
    "alerts": []
}

latest_frame = None
lock = threading.Lock()
model_lock = threading.Lock()
GRID_ROWS = 6
GRID_COLS = 8
PEOPLE_PER_CELL = 2
HARMFUL_DETECTION_ENABLED = True

def resolve_model_path(candidates):
    for name in candidates:
        full_path = os.path.join(BASE_DIR, name)
        if os.path.exists(full_path):
            return full_path
    return candidates[0]

# Use pretrained COCO models:
# - Prefer yolov8m for still-image captures to improve dense-crowd recall
# - Keep yolov8s for real-time video throughput
IMAGE_MODEL_PATH = resolve_model_path(['yolov8n.pt', 'yolov8s.pt', 'yolov8m.pt'])
image_model = YOLO(IMAGE_MODEL_PATH)
video_model = None
VIDEO_PERSON_CLASS_IDS = []

# ✅ GPU active - ENABLED for high-sensitivity processing
if torch.cuda.is_available():
     image_model.to("cuda")

def _warmup_model():
    """First prediction is several seconds; do it at startup so the first photo is instant."""
    try:
        blank = np.zeros((320, 320, 3), dtype=np.uint8)
        with model_lock:
            image_model.predict(blank, imgsz=320, verbose=False, conf=0.2)
    except Exception:
        pass

threading.Thread(target=_warmup_model, daemon=True).start()

def get_person_class_ids(m):
    try:
        names = m.names if hasattr(m, "names") else {}
        if isinstance(names, list):
            names = {idx: name for idx, name in enumerate(names)}
        elif not isinstance(names, dict):
            names = {}
        person_ids = []
        for class_id, class_name in names.items():
            lowered = str(class_name).strip().lower()
            if lowered in ("person", "people", "human", "man", "woman", "pedestrian"):
                person_ids.append(int(class_id))
        return person_ids
    except Exception:
        return []

IMAGE_PERSON_CLASS_IDS = get_person_class_ids(image_model)
# Harmful object classes (COCO-style labels) to detect alongside people.
HARMFUL_CLASS_NAMES = {
    "knife", "scissors", "baseball bat", "gun", "pistol", "rifle", "firearm"
}

def get_harmful_class_ids(m):
    try:
        names = m.names if hasattr(m, "names") else {}
        if isinstance(names, list):
            names = {idx: name for idx, name in enumerate(names)}
        elif not isinstance(names, dict):
            names = {}
        return [
            int(class_id)
            for class_id, class_name in names.items()
            if str(class_name).strip().lower() in HARMFUL_CLASS_NAMES
        ]
    except Exception:
        return []

IMAGE_HARMFUL_CLASS_IDS = get_harmful_class_ids(image_model)
VIDEO_HARMFUL_CLASS_IDS = []

def get_video_model():
    global video_model, VIDEO_PERSON_CLASS_IDS, VIDEO_HARMFUL_CLASS_IDS
    if video_model is None:
        video_model = image_model
        VIDEO_PERSON_CLASS_IDS = get_person_class_ids(video_model)
        VIDEO_HARMFUL_CLASS_IDS = get_harmful_class_ids(video_model)
    return video_model

def resize_max_dimension(frame, max_dimension):
    height, width = frame.shape[:2]
    largest_dimension = max(height, width)
    if largest_dimension <= max_dimension:
        return frame
    scale = max_dimension / float(largest_dimension)
    return cv2.resize(
        frame,
        (max(1, int(width * scale)), max(1, int(height * scale))),
        interpolation=cv2.INTER_AREA,
    )

def get_risk_level(count, threshold):
    ratio = count / threshold
    if ratio >= 0.8:
        return "danger"
    elif ratio >= 0.5:
        return "warning"
    else:
        return "safe"

def get_grid_metrics(head_boxes, frame_w, frame_h):
    cell_w = max(1, frame_w // GRID_COLS)
    cell_h = max(1, frame_h // GRID_ROWS)
    occupied = set()
    cell_counts = {}
    for x1, y1, x2, y2 in head_boxes:
        cx = max(0, min(frame_w - 1, (x1 + x2) // 2))
        cy = max(0, min(frame_h - 1, (y1 + y2) // 2))
        col = min(GRID_COLS - 1, cx // cell_w)
        row = min(GRID_ROWS - 1, cy // cell_h)
        key = (row, col)
        occupied.add(key)
        cell_counts[key] = cell_counts.get(key, 0) + 1
    per_cell_capacity = max(1, int(round(PEOPLE_PER_CELL)))
    overloaded = {k for (k, v) in cell_counts.items() if v > per_cell_capacity}
    occupied_cells = len(occupied)
    total_cells = GRID_ROWS * GRID_COLS
    occupancy_ratio = (occupied_cells / total_cells) if total_cells > 0 else 0.0
    estimated_capacity = total_cells * PEOPLE_PER_CELL
    density_count = max(len(head_boxes), int(round(occupied_cells * PEOPLE_PER_CELL)))
    return occupied, overloaded, occupied_cells, occupancy_ratio, estimated_capacity, density_count

def draw_grid(frame, occupied, overloaded):
    h, w = frame.shape[:2]
    cell_w = max(1, w // GRID_COLS)
    cell_h = max(1, h // GRID_ROWS)
    for r, c in overloaded:
        x1 = c * cell_w
        y1 = r * cell_h
        x2 = min(w - 1, x1 + cell_w)
        y2 = min(h - 1, y1 + cell_h)
        # Red box: this cell exceeded per-cell capacity.
        cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 0, 255), 2)
    for r, c in occupied:
        x1 = c * cell_w
        y1 = r * cell_h
        x2 = min(w - 1, x1 + cell_w)
        y2 = min(h - 1, y1 + cell_h)
        cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 90, 255), 1)
    for c in range(1, GRID_COLS):
        x = c * cell_w
        cv2.line(frame, (x, 0), (x, h), (255, 200, 0), 1)
    for r in range(1, GRID_ROWS):
        y = r * cell_h
        cv2.line(frame, (0, y), (w, y), (255, 200, 0), 1)

def build_head_box_from_person_box(x1, y1, x2, y2, frame_w, frame_h):
    w = max(1, x2 - x1)
    h = max(1, y2 - y1)
    head_h = max(8, int(h * 0.34))
    head_w = max(8, int(w * 0.62))
    cx = x1 + (w // 2)
    hx1 = max(0, cx - (head_w // 2))
    hy1 = max(0, y1)
    hx2 = min(frame_w - 1, hx1 + head_w)
    hy2 = min(frame_h - 1, hy1 + head_h)
    return hx1, hy1, hx2, hy2

def box_area(box):
    return max(1, (box[2] - box[0]) * (box[3] - box[1]))

def box_intersection_area(a, b):
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    return max(0, ix2 - ix1) * max(0, iy2 - iy1)

def deduplicate_raw_person_boxes(raw_boxes, frame_w, frame_h, is_blurry=False):
    """Filter low-confidence/noisy detections and suppress duplicate boxes on the same person."""
    frame_area = max(1.0, float(frame_w * frame_h))
    conf_scale = 0.75 if is_blurry else 1.0
    candidates = []

    for x1, y1, x2, y2, conf in raw_boxes:
        x1 = max(0, min(frame_w - 1, int(x1)))
        y1 = max(0, min(frame_h - 1, int(y1)))
        x2 = max(x1 + 1, min(frame_w, int(x2)))
        y2 = max(y1 + 1, min(frame_h, int(y2)))

        w = x2 - x1
        h = y2 - y1
        area_ratio = (w * h) / frame_area

        if w < 6 or h < 6:
            continue
        if area_ratio < 0.0005 and conf < 0.16:
            continue

        # Size-aware confidence floor: close-up / large boxes require stronger confidence
        # to eliminate partial-body / background duplicate detections.
        if area_ratio > 0.12:
            min_conf = 0.25 * conf_scale
        elif area_ratio > 0.04:
            min_conf = 0.16 * conf_scale
        else:
            min_conf = 0.10 * conf_scale

        if conf < min_conf:
            continue

        hx1, hy1, hx2, hy2 = build_head_box_from_person_box(x1, y1, x2, y2, frame_w, frame_h)
        if (hx2 - hx1) < 6 or (hy2 - hy1) < 6:
            continue

        candidates.append((x1, y1, x2, y2, float(conf), (hx1, hy1, hx2, hy2)))

    candidates.sort(key=lambda item: item[4], reverse=True)
    kept_persons = []
    kept_heads = []

    for cand in candidates:
        px1, py1, px2, py2, _conf, head_box = cand
        p_box = (px1, py1, px2, py2)
        p_area = box_area(p_box)
        h_area = box_area(head_box)

        suppress = False
        for idx, kp in enumerate(kept_persons):
            kp_area = box_area(kp)
            p_inter = box_intersection_area(p_box, kp)
            if p_inter > 0:
                p_iou = p_inter / float(p_area + kp_area - p_inter)
                p_contain = p_inter / float(min(p_area, kp_area))
                if p_iou > 0.50 or ((p_area / frame_area > 0.08 or kp_area / frame_area > 0.08) and p_contain > 0.65):
                    suppress = True
                    break

            kh = kept_heads[idx]
            kh_area = box_area(kh)
            h_inter = box_intersection_area(head_box, kh)
            if h_inter > 0:
                h_iou = h_inter / float(h_area + kh_area - h_inter)
                h_contain = h_inter / float(min(h_area, kh_area))
                if h_iou > 0.45 or h_contain > 0.70:
                    suppress = True
                    break

        if not suppress:
            kept_persons.append(p_box)
            kept_heads.append(head_box)

    return kept_persons, kept_heads

def filter_and_deduplicate_person_boxes(boxes, person_class_ids, frame_w, frame_h):
    raw = []
    for b in boxes:
        cls_id = int(b.cls[0]) if b.cls is not None else -1
        if len(person_class_ids) > 0 and cls_id not in person_class_ids:
            continue
        conf = float(b.conf[0])
        x1, y1, x2, y2 = map(int, b.xyxy[0].tolist())
        raw.append((x1, y1, x2, y2, conf))
    return deduplicate_raw_person_boxes(raw, frame_w, frame_h)

def intersection_ratio(a, b):
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1 = max(ax1, bx1)
    iy1 = max(ay1, by1)
    ix2 = min(ax2, bx2)
    iy2 = min(ay2, by2)
    iw = max(0, ix2 - ix1)
    ih = max(0, iy2 - iy1)
    inter = iw * ih
    a_area = max(1, (ax2 - ax1) * (ay2 - ay1))
    return inter / float(a_area)

def detect_fire_candidate(frame_bgr, prev_gray, person_boxes):
    """Fire candidate using color + motion checks to reduce static-light/image false positives."""
    hsv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2HSV)
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)

    # Stricter fire-like color ranges (high saturation/brightness).
    mask1 = cv2.inRange(hsv, (5, 170, 170), (28, 255, 255))
    mask2 = cv2.inRange(hsv, (170, 170, 170), (179, 255, 255))
    fire_mask = cv2.bitwise_or(mask1, mask2)
    fire_mask = cv2.medianBlur(fire_mask, 5)

    kernel = np.ones((3, 3), np.uint8)
    fire_mask = cv2.morphologyEx(fire_mask, cv2.MORPH_OPEN, kernel, iterations=1)
    fire_mask = cv2.dilate(fire_mask, kernel, iterations=1)

    contours, _ = cv2.findContours(fire_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    boxes = []
    fire_area = 0
    for c in contours:
        area = cv2.contourArea(c)
        if area < 260:
            continue
        x, y, w, h = cv2.boundingRect(c)
        if w < 10 or h < 10:
            continue
        fb = (x, y, x + w, y + h)
        # Reject boxes that mostly overlap person regions (skin/clothes false fire).
        if any(intersection_ratio(fb, pb) > 0.55 for pb in person_boxes):
            continue
        boxes.append(fb)
        fire_area += area

    h, w = frame_bgr.shape[:2]
    frame_area = max(1.0, float(h * w))
    color_ratio = fire_area / frame_area

    motion_ratio = 0.0
    if prev_gray is not None:
        diff = cv2.absdiff(gray, prev_gray)
        _, motion_mask = cv2.threshold(diff, 18, 255, cv2.THRESH_BINARY)
        fire_motion = cv2.bitwise_and(motion_mask, fire_mask)
        fire_pixels = max(1, int(cv2.countNonZero(fire_mask)))
        motion_ratio = float(cv2.countNonZero(fire_motion)) / float(fire_pixels)

    # Candidate needs enough fire color and flicker/motion.
    candidate = (color_ratio > 0.006) and (motion_ratio > 0.10) and (len(boxes) > 0)
    confidence = min(1.0, (color_ratio / 0.02) * 0.55 + (motion_ratio / 0.30) * 0.45)
    return candidate, confidence, boxes, gray

def reset_runtime_state(hard_reset=False):
    global current_stats, latest_frame, processing_active
    
    with lock:
        current_stats["peopleCount"] = 0
        current_stats["instantCount"] = 0
        current_stats["uniqueCount"] = 0
        current_stats["harmfulObjectCount"] = 0
        current_stats["harmfulObjectLabels"] = []
        current_stats["frameVersion"] += 1
        current_stats["riskLevel"] = "safe"
        current_stats["counting"] = False
        current_stats["processingSeconds"] = 0
        current_stats["countMode"] = "head+grid-density"
        current_stats["gridRows"] = GRID_ROWS
        current_stats["gridCols"] = GRID_COLS
        current_stats["occupiedCells"] = 0
        current_stats["occupancyRatio"] = 0.0
        current_stats["estimatedCapacity"] = GRID_ROWS * GRID_COLS * PEOPLE_PER_CELL
        current_stats["densityEstimate"] = 0
        current_stats["harmfulDetectionEnabled"] = HARMFUL_DETECTION_ENABLED
        current_stats["fireDetected"] = False
        current_stats["fireConfidence"] = 0.0
        current_stats["blurDetected"] = False
        current_stats["blurScore"] = 0.0
        current_stats["headBoxes"] = []
        current_stats["harmfulBoxes"] = []
        current_stats["videoOpenError"] = ""
        current_stats["timestamp"] = time.strftime("%H:%M:%S")
        current_stats["trendData"] = []
        current_stats["alerts"] = []
        latest_frame = None
        
        if hard_reset:
            current_stats["logs"] = []
        else:
            current_stats["logs"].insert(0, {
                "timestamp": time.strftime("%H:%M:%S"),
                "event": "System State Reset",
                "count": 0,
                "status": "OK"
            })
            if len(current_stats["logs"]) > 20:
                current_stats["logs"].pop()

def process_video(source, session_id, source_type='video'):
    global processing_active, latest_frame, current_stats, processing_session_id
    
    try:
        cap = cv2.VideoCapture(source)
        if not cap.isOpened():
            src_desc = "camera" if source_type == "camera" else os.path.basename(str(source))
            with lock:
                current_stats["videoOpenError"] = f"Unable to open source: {src_desc}"
                current_stats["logs"].insert(0, {
                    "timestamp": time.strftime("%H:%M:%S"),
                    "event": current_stats["videoOpenError"],
                    "count": 0,
                    "status": "ERROR"
                })
                if len(current_stats["logs"]) > 20:
                    current_stats["logs"].pop()
            return

        frame_idx = 0
        start_time = time.time()
        last_harmful_signature = None
        prev_fire_gray = None
        fire_persist_frames = 0
        fire_alert_active = False

        last_log_time = time.time()
        source_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        # About two detections per second of footage, run back-to-back so a one-minute
        # file finishes in a few seconds instead of playing out in real time.
        sample_stride = 1 if source_type == 'camera' or source_fps < 2 else max(1, int(round(source_fps / 2.0)))
        
        while processing_active and cap.isOpened():
            with lock:
                if session_id != processing_session_id:
                    break
            if source_type != 'camera' and frame_idx > 0 and (frame_idx % sample_stride) != 0:
                if not cap.grab():
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    frame_idx = 0
                    continue
                frame_idx += 1
                continue

            ret, frame = cap.read()
            if not ret:
                # Loop uploaded files, but keep trying for live camera.
                if source_type == 'camera':
                    time.sleep(0.03)
                else:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    frame_idx = 0
                continue

            frame = resize_max_dimension(frame, 416)
            frame_idx += 1
            
            infer_kwargs = {
                "conf": 0.2,
                "iou": 0.45,
                "imgsz": 320,
                "augment": False,
                "verbose": False,
                "max_det": 80
            }
            vm = get_video_model()
            target_classes = []
            if len(VIDEO_PERSON_CLASS_IDS) > 0:
                target_classes.extend(VIDEO_PERSON_CLASS_IDS)
            if HARMFUL_DETECTION_ENABLED and len(VIDEO_HARMFUL_CLASS_IDS) > 0:
                target_classes.extend(VIDEO_HARMFUL_CLASS_IDS)
            if len(target_classes) > 0:
                infer_kwargs["classes"] = sorted(list(set(target_classes)))
            with model_lock:
                results = vm(frame, **infer_kwargs)[0]

            instant_count = 0
            person_boxes, head_boxes = filter_and_deduplicate_person_boxes(
                results.boxes, VIDEO_PERSON_CLASS_IDS, frame.shape[1], frame.shape[0]
            )
            raw_harms = []
            class_names = vm.names if isinstance(vm.names, dict) else {}

            for box in results.boxes:
                cls_id = int(box.cls[0]) if box.cls is not None else -1
                if HARMFUL_DETECTION_ENABLED and cls_id in VIDEO_HARMFUL_CLASS_IDS:
                    x1, y1, x2, y2 = map(int, box.xyxy[0].tolist())
                    conf = float(box.conf[0])
                    cls_name = str(class_names.get(cls_id, "harmful"))
                    raw_harms.append((cls_name, conf, x1, y1, x2, y2))

            harmful_hits = deduplicate_harmful_hits(raw_harms)

            instant_count = len(head_boxes)
            for hx1, hy1, hx2, hy2 in head_boxes:
                cv2.rectangle(frame, (hx1, hy1), (hx2, hy2), (0, 255, 0), 2)
                cv2.putText(frame, "Head", (hx1, max(12, hy1 - 6)),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 255, 0), 2)
            occupied_cells, occupancy_ratio, estimated_capacity, density_count = 0, 0.0, GRID_ROWS * GRID_COLS * PEOPLE_PER_CELL, instant_count
            occupied = set()
            occupied, overloaded, occupied_cells, occupancy_ratio, estimated_capacity, density_count = get_grid_metrics(
                head_boxes, frame.shape[1], frame.shape[0]
            )
            draw_grid(frame, occupied, overloaded)

            for cls_name, conf, x1, y1, x2, y2 in harmful_hits:
                cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 0, 255), 2)
                cv2.putText(
                    frame,
                    f"{cls_name} {conf:.2f}",
                    (x1, max(10, y1 - 8)),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.5,
                    (0, 0, 255),
                    2
                )

            fire_candidate, fire_conf, fire_boxes, prev_fire_gray = detect_fire_candidate(
                frame, prev_fire_gray, person_boxes
            )
            if fire_candidate:
                fire_persist_frames += 1
            else:
                fire_persist_frames = max(0, fire_persist_frames - 1)
            fire_detected = fire_persist_frames >= 6
            if fire_detected:
                for x1, y1, x2, y2 in fire_boxes:
                    cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 0, 255), 2)
                    cv2.putText(frame, f"FIRE {fire_conf:.2f}", (x1, max(12, y1 - 6)),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 255), 2)
                
            now = time.strftime("%H:%M:%S")
            # Create a unique time string for smooth graphing (include frame index)
            unique_time = f"{now}.{frame_idx % 100:02d}"
            # Strictly current-frame count (no cumulative carry-over).
            # Strict visual count: count equals visible head boxes.
            people_count = instant_count
            risk = get_risk_level(people_count, current_stats["threshold"])
            if len(harmful_hits) > 0 or fire_detected:
                risk = "danger"
            
            with lock:
                prev_count = current_stats["peopleCount"]
                current_stats["peopleCount"] = people_count
                current_stats["instantCount"] = instant_count
                current_stats["uniqueCount"] = people_count
                current_stats["occupiedCells"] = occupied_cells
                current_stats["occupancyRatio"] = round(occupancy_ratio, 3)
                current_stats["estimatedCapacity"] = estimated_capacity
                current_stats["densityEstimate"] = density_count
                harmful_labels = sorted(list(set([h[0] for h in harmful_hits])))
                if fire_detected:
                    harmful_labels = sorted(list(set(harmful_labels + ["fire"])))
                current_stats["harmfulObjectCount"] = len(harmful_labels)
                current_stats["harmfulObjectLabels"] = harmful_labels
                current_stats["fireDetected"] = fire_detected
                current_stats["fireConfidence"] = round(float(fire_conf), 3) if fire_detected else 0.0
                current_stats["riskLevel"] = risk
                current_stats["counting"] = True
                current_stats["processingSeconds"] = int(time.time() - start_time)
                current_stats["timestamp"] = now
                
                # Update trendData for every frame for smooth graphing
                current_stats["trendData"].append({"time": unique_time, "count": people_count})
                if len(current_stats["trendData"]) > 100: # Increased limit for smoother transitions
                    current_stats["trendData"].pop(0)
                
                current_time = time.time()
                if people_count != prev_count or (current_time - last_log_time > 5):
                    log_entry = {
                        "timestamp": now,
                        "event": "Crowd Density Update",
                        "count": people_count,
                        "status": "OK" if risk == "safe" else risk.upper()
                    }
                    current_stats["logs"].insert(0, log_entry)
                    if len(current_stats["logs"]) > 20:
                        current_stats["logs"].pop()
                    last_log_time = current_time

                if risk != "safe":
                    if len(current_stats["alerts"]) == 0 or current_stats["alerts"][0]["risk"] != risk or people_count != current_stats["alerts"][0]["count"]:
                        alert = {"timestamp": now, "count": people_count, "risk": risk, "triggered": True}
                        current_stats["alerts"].insert(0, alert)
                        if len(current_stats["alerts"]) > 20:
                            current_stats["alerts"].pop()
                        
                        risk_log = {"timestamp": now, "event": f"{risk.capitalize()} Risk Alert", "count": people_count, "status": risk.upper()}
                        current_stats["logs"].insert(0, risk_log)

                if len(harmful_hits) > 0:
                    harmful_labels = sorted(list(set([h[0] for h in harmful_hits])))
                    harmful_signature = "|".join(harmful_labels)
                    if harmful_signature != last_harmful_signature:
                        harm_log = {
                            "timestamp": now,
                            "event": f"Harmful Object Alert: {', '.join(harmful_labels)}",
                            "count": people_count,
                            "status": "DANGER"
                        }
                        current_stats["logs"].insert(0, harm_log)
                        current_stats["alerts"].insert(0, {"timestamp": now, "count": people_count, "risk": "danger", "triggered": True})
                        if len(current_stats["logs"]) > 20:
                            current_stats["logs"].pop()
                        if len(current_stats["alerts"]) > 20:
                            current_stats["alerts"].pop()
                        last_harmful_signature = harmful_signature

                if fire_detected and not fire_alert_active:
                    fire_alert_active = True
                    fire_log = {
                        "timestamp": now,
                        "event": f"Fire Alert (confidence {fire_conf:.2f})",
                        "count": people_count,
                        "status": "DANGER"
                    }
                    current_stats["logs"].insert(0, fire_log)
                    current_stats["alerts"].insert(0, {"timestamp": now, "count": people_count, "risk": "danger", "triggered": True})
                    if len(current_stats["logs"]) > 20:
                        current_stats["logs"].pop()
                    if len(current_stats["alerts"]) > 20:
                        current_stats["alerts"].pop()
                if (not fire_detected) and fire_alert_active:
                    fire_alert_active = False

                _, buffer = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 78])
                latest_frame = buffer.tobytes()
                current_stats["frameVersion"] += 1
                
            if source_type == 'camera':
                time.sleep(0.01)
            
        cap.release()
    except Exception as e:
        import traceback
        traceback.print_exc()
        # Save error to log so frontend sees it
        with lock:
            current_stats["logs"].insert(0, {"timestamp": time.strftime("%H:%M:%S"), "event": f"CRASH: {str(e)}", "count": 0, "status": "ERROR"})
    finally:
        processing_active = False
        with lock:
            if session_id == processing_session_id:
                current_stats["counting"] = False

def detect_and_enhance_blur(frame):
    """Detect motion/focus blur via Laplacian variance without distorting primary YOLO features."""
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    blur_score = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    is_blurry = blur_score < 60.0
    return frame, is_blurry, blur_score

def deduplicate_harmful_hits(raw_harms):
    """Suppress overlapping multi-class harmful detections on the same object."""
    filtered = []
    for cls_name, conf, x1, y1, x2, y2 in raw_harms:
        lowered = str(cls_name).strip().lower()
        # Baseball bat is prone to false-matching vertical knives/poles at very low confidence.
        min_conf = 0.28 if lowered == "baseball bat" else 0.09
        if conf < min_conf:
            continue
        filtered.append((cls_name, conf, x1, y1, x2, y2))

    # Prefer higher confidence, and break close ties in favor of bladed/weapon labels over baseball bat.
    filtered.sort(
        key=lambda h: (h[1], 0 if str(h[0]).strip().lower() == "baseball bat" else 1),
        reverse=True,
    )
    kept = []
    for cand in filtered:
        c_box = cand[2:]
        c_area = box_area(c_box)
        suppress = False
        for k in kept:
            k_box = k[2:]
            k_area = box_area(k_box)
            inter = box_intersection_area(c_box, k_box)
            if inter <= 0:
                continue
            iou = inter / float(c_area + k_area - inter)
            contain = inter / float(min(c_area, k_area))
            if iou > 0.30 or contain > 0.55:
                suppress = True
                break
        if not suppress:
            kept.append(cand)
    return kept

def process_image(image_path, fast=False, keep_history=False):
    global latest_frame, current_stats
    # Always one model pass. Rotation search and tile grids were taking several seconds per photo.
    fast = True

    try:
        frame = cv2.imread(image_path)
        if frame is None:
            raise ValueError("Unable to read uploaded image")

        frame_h, frame_w = frame.shape[:2]
        max_limit = 640 if fast else 1280
        max_dim = max(frame_h, frame_w)
        if max_dim > max_limit:
            scale = float(max_limit) / float(max_dim)
            frame = cv2.resize(frame, (max(1, int(frame_w * scale)), max(1, int(frame_h * scale))))
            frame_h, frame_w = frame.shape[:2]

        infer_frame, is_blurry, blur_score = detect_and_enhance_blur(frame)
        person_classes = IMAGE_PERSON_CLASS_IDS if len(IMAGE_PERSON_CLASS_IDS) > 0 else None
        class_names = image_model.names if isinstance(image_model.names, dict) else {}

        def run_person_infer(img, imgsz=1280, conf=0.10, classes=None):
            kwargs = {
                "conf": conf,
                "iou": 0.45,
                "imgsz": imgsz,
                "augment": False,
                "verbose": False,
                "max_det": 500
            }
            active_classes = person_classes if classes is None else classes
            if active_classes is not None:
                kwargs["classes"] = active_classes
            with model_lock:
                return image_model(img, **kwargs)[0]

        def extract_persons(boxes, ox=0, oy=0):
            persons = []
            for b in boxes:
                cls_id = int(b.cls[0]) if b.cls is not None else -1
                if len(IMAGE_PERSON_CLASS_IDS) > 0 and cls_id not in IMAGE_PERSON_CLASS_IDS:
                    continue
                conf = float(b.conf[0])
                x1, y1, x2, y2 = map(int, b.xyxy[0].tolist())
                persons.append((x1 + ox, y1 + oy, x2 + ox, y2 + oy, conf))
            return persons

        def run_harmful_infer(img):
            if not HARMFUL_DETECTION_ENABLED or len(IMAGE_HARMFUL_CLASS_IDS) == 0:
                return []
            harms = []
            passes = ((640, False),) if fast else ((320, False), (640, True), (1280, False))
            for sz, aug in passes:
                with model_lock:
                    res = image_model(
                        img,
                        conf=0.07,
                        iou=0.45,
                        imgsz=sz,
                        augment=aug,
                        classes=IMAGE_HARMFUL_CLASS_IDS,
                        verbose=False,
                        max_det=100
                    )[0]
                for b in res.boxes:
                    cls_id = int(b.cls[0]) if b.cls is not None else -1
                    conf = float(b.conf[0])
                    if cls_id in IMAGE_HARMFUL_CLASS_IDS and conf >= 0.08:
                        x1, y1, x2, y2 = map(int, b.xyxy[0].tolist())
                        cls_name = str(class_names.get(cls_id, "harmful"))
                        harms.append((cls_name, conf, x1, y1, x2, y2))
            return harms

        base_conf = 0.07 if is_blurry else 0.10
        primary_imgsz = 416 if fast else 960
        fast_classes = None
        if fast:
            fast_classes = list(IMAGE_PERSON_CLASS_IDS)
            if HARMFUL_DETECTION_ENABLED:
                fast_classes.extend(IMAGE_HARMFUL_CLASS_IDS)
            fast_classes = sorted(set(fast_classes)) or None
        pass_results = run_person_infer(
            infer_frame,
            imgsz=primary_imgsz,
            conf=base_conf,
            classes=fast_classes,
        )
        raw_persons = extract_persons(pass_results.boxes)

        frame_area = max(1.0, float(frame_w * frame_h))
        max_area_ratio = max(
            (((x2 - x1) * (y2 - y1)) / frame_area for (x1, y1, x2, y2, _c) in raw_persons),
            default=0.0,
        )

        # Recover sideways-oriented mobile captures if 0-deg pass finds very few small people.
        if (not fast) and len(raw_persons) <= 5 and max_area_ratio < 0.12:
            best_rot = None
            best_rot_count = len(raw_persons)
            for rot_code in (cv2.ROTATE_90_COUNTERCLOCKWISE, cv2.ROTATE_90_CLOCKWISE):
                rot_img = cv2.rotate(infer_frame, rot_code)
                rot_res = run_person_infer(rot_img, imgsz=960, conf=0.10)
                rot_persons = extract_persons(rot_res.boxes)
                if len(rot_persons) >= max(6, best_rot_count * 2 + 2):
                    best_rot = rot_code
                    best_rot_count = len(rot_persons)
            if best_rot is not None:
                frame = cv2.rotate(frame, best_rot)
                infer_frame = cv2.rotate(infer_frame, best_rot)
                frame_h, frame_w = frame.shape[:2]
                frame_area = max(1.0, float(frame_w * frame_h))
                pass_results = run_person_infer(infer_frame, imgsz=1280, conf=base_conf)
                raw_persons = extract_persons(pass_results.boxes)
                max_area_ratio = max(
                    (((x2 - x1) * (y2 - y1)) / frame_area for (x1, y1, x2, y2, _c) in raw_persons),
                    default=0.0,
                )

        def add_tile_grid(grid_n, imgsz=640, conf=0.10):
            step_x = frame_w / float(grid_n)
            step_y = frame_h / float(grid_n)
            tw = max(64, int(step_x * 1.15))
            th = max(64, int(step_y * 1.15))
            for r in range(grid_n):
                for c in range(grid_n):
                    ox = min(max(0, int(c * step_x)), max(0, frame_w - tw))
                    oy = min(max(0, int(r * step_y)), max(0, frame_h - th))
                    crop = infer_frame[oy:oy + th, ox:ox + tw]
                    tile_res = run_person_infer(crop, imgsz=imgsz, conf=conf)
                    raw_persons.extend(extract_persons(tile_res.boxes, ox=ox, oy=oy))

        kept_persons, head_boxes = deduplicate_raw_person_boxes(raw_persons, frame_w, frame_h, is_blurry=is_blurry)

        # Adaptive multi-scale tiling for dense/distant crowds & stadiums (skipped for close-ups and fast live frames).
        if (not fast) and max_area_ratio < 0.15:
            add_tile_grid(2, imgsz=960, conf=0.11 if not is_blurry else 0.08)
            kept_persons, head_boxes = deduplicate_raw_person_boxes(raw_persons, frame_w, frame_h, is_blurry=is_blurry)
            areas = sorted(((p[2] - p[0]) * (p[3] - p[1])) / frame_area for p in kept_persons)
            med_area = areas[len(areas) // 2] if areas else 1.0
            if len(kept_persons) >= 10 and med_area < 0.015:
                add_tile_grid(3, imgsz=640, conf=0.10 if not is_blurry else 0.08)
                kept_persons, head_boxes = deduplicate_raw_person_boxes(raw_persons, frame_w, frame_h, is_blurry=is_blurry)
                areas = sorted(((p[2] - p[0]) * (p[3] - p[1])) / frame_area for p in kept_persons)
                med_area = areas[len(areas) // 2] if areas else 1.0
                if len(kept_persons) >= 35 and med_area < 0.008:
                    add_tile_grid(4, imgsz=640, conf=0.10 if not is_blurry else 0.08)
                    kept_persons, head_boxes = deduplicate_raw_person_boxes(raw_persons, frame_w, frame_h, is_blurry=is_blurry)

        if fast:
            raw_harms = []
            if HARMFUL_DETECTION_ENABLED:
                for b in pass_results.boxes:
                    cls_id = int(b.cls[0]) if b.cls is not None else -1
                    if cls_id in IMAGE_HARMFUL_CLASS_IDS:
                        x1, y1, x2, y2 = map(int, b.xyxy[0].tolist())
                        raw_harms.append((
                            str(class_names.get(cls_id, "harmful")),
                            float(b.conf[0]),
                            x1,
                            y1,
                            x2,
                            y2,
                        ))
        else:
            raw_harms = run_harmful_infer(infer_frame)
        harmful_hits = deduplicate_harmful_hits(raw_harms)

        people_count = len(head_boxes)
        for (hx1, hy1, hx2, hy2) in head_boxes:
            cv2.rectangle(frame, (hx1, hy1), (hx2, hy2), (0, 255, 0), 2)
            cv2.putText(frame, "Head", (hx1, max(12, hy1 - 6)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 255, 0), 2)
        for cls_name, conf, x1, y1, x2, y2 in harmful_hits:
            cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 0, 255), 2)
            cv2.putText(
                frame,
                f"{cls_name} {conf:.2f}",
                (x1, max(12, y1 - 8)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.5,
                (0, 0, 255),
                2
            )

        occupied, overloaded, occupied_cells, occupancy_ratio, estimated_capacity, density_count = get_grid_metrics(
            head_boxes, frame_w, frame_h
        )
        draw_grid(frame, occupied, overloaded)
        # Strict visual count: count equals visible head boxes.
        people_count = len(head_boxes)

        norm_heads = [
            [round(hx1 / float(frame_w), 4), round(hy1 / float(frame_h), 4), round(hx2 / float(frame_w), 4), round(hy2 / float(frame_h), 4)]
            for (hx1, hy1, hx2, hy2) in head_boxes
        ]
        norm_harms = [
            {
                "label": cls_name,
                "conf": round(float(conf), 2),
                "box": [round(x1 / float(frame_w), 4), round(y1 / float(frame_h), 4), round(x2 / float(frame_w), 4), round(y2 / float(frame_h), 4)]
            }
            for (cls_name, conf, x1, y1, x2, y2) in harmful_hits
        ]

        _, buffer = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 78])
        now = time.strftime("%H:%M:%S")
        risk = get_risk_level(people_count, current_stats["threshold"])
        harmful_labels = sorted(list(set([h[0] for h in harmful_hits])))
        if len(harmful_hits) > 0:
            risk = "danger"

        with lock:
            prev_count = current_stats["peopleCount"]
            latest_frame = buffer.tobytes()
            current_stats["frameVersion"] += 1
            current_stats["peopleCount"] = people_count
            current_stats["instantCount"] = people_count
            current_stats["uniqueCount"] = people_count
            current_stats["occupiedCells"] = occupied_cells
            current_stats["occupancyRatio"] = round(occupancy_ratio, 3)
            current_stats["estimatedCapacity"] = estimated_capacity
            current_stats["densityEstimate"] = density_count
            current_stats["harmfulObjectCount"] = len(harmful_labels)
            current_stats["harmfulObjectLabels"] = harmful_labels
            current_stats["fireDetected"] = False
            current_stats["fireConfidence"] = 0.0
            current_stats["blurDetected"] = is_blurry
            current_stats["blurScore"] = round(blur_score, 1)
            current_stats["headBoxes"] = norm_heads
            current_stats["harmfulBoxes"] = norm_harms
            current_stats["riskLevel"] = risk
            current_stats["counting"] = False
            current_stats["processingSeconds"] = 0
            current_stats["timestamp"] = now
            if keep_history:
                current_stats["trendData"].append({"time": now, "count": people_count})
                if len(current_stats["trendData"]) > 100:
                    current_stats["trendData"].pop(0)
            else:
                current_stats["trendData"] = [{"time": now, "count": people_count}]
            event_label = "Image Count Complete (Blur Enhanced)" if is_blurry else "Image Count Complete"
            if (not keep_history) or people_count != prev_count or len(current_stats["logs"]) == 0:
                current_stats["logs"].insert(0, {
                    "timestamp": now,
                    "event": "Live Camera Update" if keep_history else event_label,
                    "count": people_count,
                    "status": "OK" if risk == "safe" else risk.upper()
                })
            if len(harmful_labels) > 0:
                current_stats["logs"].insert(0, {
                    "timestamp": now,
                    "event": f"Harmful Object Alert: {', '.join(harmful_labels)}",
                    "count": people_count,
                    "status": "DANGER"
                })
            while len(current_stats["logs"]) > 20:
                current_stats["logs"].pop()
            if risk != "safe":
                current_stats["alerts"].insert(0, {
                    "timestamp": now,
                    "count": people_count,
                    "risk": risk,
                    "triggered": True
                })
                if len(current_stats["alerts"]) > 20:
                    current_stats["alerts"].pop()
    except Exception as e:
        with lock:
            current_stats["logs"].insert(0, {
                "timestamp": time.strftime("%H:%M:%S"),
                "event": f"IMAGE PROCESS ERROR: {str(e)}",
                "count": 0,
                "status": "ERROR"
            })

def stop_active_worker():
    global processing_active, processing_thread, processing_session_id
    processing_active = False
    processing_session_id += 1
    t = processing_thread
    if t is not None and t.is_alive() and t is not threading.current_thread():
        t.join(timeout=2.0)
    processing_thread = None

def find_latest_uploaded_file(prefix):
    matches = []
    for name in os.listdir(app.config['UPLOAD_FOLDER']):
        if name.startswith(prefix):
            p = os.path.join(app.config['UPLOAD_FOLDER'], name)
            if os.path.isfile(p):
                matches.append((os.path.getmtime(p), p))
    if not matches:
        return None
    matches.sort(key=lambda item: item[0], reverse=True)
    return matches[0][1]

@app.route('/upload', methods=['POST'])
def upload_video():
    global uploaded_media_type

    keep_history = str(request.form.get('keepHistory', '')).strip().lower() in ('1', 'true', 'yes')
    stop_active_worker()
    if not keep_history:
        reset_runtime_state(hard_reset=True)

    file = request.files.get('media') or request.files.get('video') or request.files.get('image')
    if file is None:
        return jsonify({"error": "No media file"}), 400
    if file.filename == '':
        return jsonify({"error": "No selected file"}), 400

    _, ext = os.path.splitext(file.filename.lower())
    image_exts = ('.jpg', '.jpeg', '.png', '.bmp', '.webp')
    is_image = ext in image_exts or (file.mimetype is not None and file.mimetype.startswith('image/'))
    if is_image and ext not in image_exts:
        ext = '.jpg'
    video_exts = ('.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v')
    stamp = int(time.time() * 1000)
    if is_image:
        file_name = f'input_image_{stamp}{ext}'
    else:
        if ext not in video_exts:
            ext = '.mp4'
        file_name = f'input_video_{stamp}{ext}'
    file_path = os.path.join(app.config['UPLOAD_FOLDER'], file_name)

    # Remove old input files safely (ignore Windows file-lock if a handle is still closing).
    for old_name in os.listdir(app.config['UPLOAD_FOLDER']):
        if old_name.startswith('input_video') or old_name.startswith('input_image'):
            old_path = os.path.join(app.config['UPLOAD_FOLDER'], old_name)
            if os.path.isfile(old_path):
                try:
                    os.remove(old_path)
                except OSError:
                    pass

    file.save(file_path)
    uploaded_media_type = 'image' if is_image else 'video'
    with lock:
        current_stats["mediaType"] = uploaded_media_type
    return jsonify({"message": "File uploaded successfully", "mediaType": uploaded_media_type})

@app.route('/frame', methods=['POST'])
def analyze_live_frame():
    global latest_frame

    frame_file = request.files.get('frame')
    if frame_file is None:
        return jsonify({"error": "No camera frame provided"}), 400

    encoded_frame = frame_file.read(2 * 1024 * 1024 + 1)
    if not encoded_frame:
        return jsonify({"error": "Camera frame is empty"}), 400
    if len(encoded_frame) > 2 * 1024 * 1024:
        return jsonify({"error": "Camera frame exceeds the 2 MB limit"}), 413

    frame = cv2.imdecode(np.frombuffer(encoded_frame, dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None:
        return jsonify({"error": "Camera frame is not a supported image"}), 400

    frame = resize_max_dimension(frame, 416)
    frame_h, frame_w = frame.shape[:2]
    vm = get_video_model()
    target_classes = list(VIDEO_PERSON_CLASS_IDS)
    if HARMFUL_DETECTION_ENABLED:
        target_classes.extend(VIDEO_HARMFUL_CLASS_IDS)
    infer_kwargs = {
        "conf": 0.2,
        "iou": 0.45,
        "imgsz": 320,
        "augment": False,
        "verbose": False,
        "max_det": 100,
    }
    if target_classes:
        infer_kwargs["classes"] = sorted(set(target_classes))

    started_at = time.time()
    with model_lock:
        results = vm(frame, **infer_kwargs)[0]

    person_boxes, head_boxes = filter_and_deduplicate_person_boxes(
        results.boxes, VIDEO_PERSON_CLASS_IDS, frame_w, frame_h
    )
    class_names = vm.names if isinstance(vm.names, dict) else {}
    raw_harms = []
    if HARMFUL_DETECTION_ENABLED:
        for box in results.boxes:
            cls_id = int(box.cls[0]) if box.cls is not None else -1
            if cls_id in VIDEO_HARMFUL_CLASS_IDS:
                x1, y1, x2, y2 = map(int, box.xyxy[0].tolist())
                raw_harms.append((
                    str(class_names.get(cls_id, "harmful")),
                    float(box.conf[0]),
                    x1,
                    y1,
                    x2,
                    y2,
                ))
    harmful_hits = deduplicate_harmful_hits(raw_harms)

    for hx1, hy1, hx2, hy2 in head_boxes:
        cv2.rectangle(frame, (hx1, hy1), (hx2, hy2), (0, 255, 0), 2)
    for cls_name, confidence, x1, y1, x2, y2 in harmful_hits:
        cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 0, 255), 2)
        cv2.putText(
            frame,
            f"{cls_name} {confidence:.2f}",
            (x1, max(10, y1 - 8)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.5,
            (0, 0, 255),
            2,
        )

    occupied, overloaded, occupied_cells, occupancy_ratio, estimated_capacity, density_count = get_grid_metrics(
        head_boxes, frame_w, frame_h
    )
    draw_grid(frame, occupied, overloaded)
    encoded_ok, output_frame = cv2.imencode(
        '.jpg',
        frame,
        [int(cv2.IMWRITE_JPEG_QUALITY), 75],
    )
    if not encoded_ok:
        return jsonify({"error": "Unable to encode analyzed frame"}), 500

    people_count = len(head_boxes)
    harmful_labels = sorted({item[0] for item in harmful_hits})
    now = time.strftime("%H:%M:%S")
    head_boxes_normalized = [
        [
            round(x1 / float(frame_w), 4),
            round(y1 / float(frame_h), 4),
            round(x2 / float(frame_w), 4),
            round(y2 / float(frame_h), 4),
        ]
        for x1, y1, x2, y2 in head_boxes
    ]
    harmful_boxes_normalized = [
        {
            "label": label,
            "conf": round(float(confidence), 2),
            "box": [
                round(x1 / float(frame_w), 4),
                round(y1 / float(frame_h), 4),
                round(x2 / float(frame_w), 4),
                round(y2 / float(frame_h), 4),
            ],
        }
        for label, confidence, x1, y1, x2, y2 in harmful_hits
    ]

    with lock:
        previous_count = current_stats["peopleCount"]
        threshold = current_stats["threshold"]
        risk = get_risk_level(people_count, threshold)
        if harmful_hits:
            risk = "danger"

        latest_frame = output_frame.tobytes()
        current_stats.update({
            "frameVersion": current_stats["frameVersion"] + 1,
            "peopleCount": people_count,
            "instantCount": people_count,
            "uniqueCount": people_count,
            "harmfulObjectCount": len(harmful_labels),
            "harmfulObjectLabels": harmful_labels,
            "occupiedCells": occupied_cells,
            "occupancyRatio": round(occupancy_ratio, 3),
            "estimatedCapacity": estimated_capacity,
            "densityEstimate": density_count,
            "riskLevel": risk,
            "counting": False,
            "mediaType": "camera",
            "processingSeconds": round(time.time() - started_at, 2),
            "timestamp": now,
            "headBoxes": head_boxes_normalized,
            "harmfulBoxes": harmful_boxes_normalized,
            "fireDetected": False,
            "fireConfidence": 0.0,
            "blurDetected": False,
            "blurScore": 0.0,
            "videoOpenError": "",
        })
        current_stats["trendData"].append({"time": now, "count": people_count})
        if len(current_stats["trendData"]) > 100:
            current_stats["trendData"].pop(0)
        if people_count != previous_count or not current_stats["logs"]:
            current_stats["logs"].insert(0, {
                "timestamp": now,
                "event": "Live Camera Update",
                "count": people_count,
                "status": "OK" if risk == "safe" else risk.upper(),
            })
            if len(current_stats["logs"]) > 20:
                current_stats["logs"].pop()
        stats = dict(current_stats)

    return jsonify(stats)

@app.route('/start', methods=['POST'])
def start_processing():
    global processing_active, processing_thread, uploaded_media_type, processing_session_id

    if processing_active:
        stop_active_worker()

    request_data = request.get_json(silent=True) or {}
    requested_source = str(request_data.get("source", "")).strip().lower()
    fast_mode = bool(request_data.get("fast", False))
    keep_history = bool(request_data.get("keepHistory", False))
    explicit_camera = requested_source in ("camera", "webcam", "live")
    explicit_upload = requested_source in ("upload", "uploaded", "video", "file")

    video_path = find_latest_uploaded_file('input_video')
    image_path = find_latest_uploaded_file('input_image')

    # Default behavior:
    # - If user explicitly requests camera/upload, honor it.
    # - Else if upload exists, process uploaded media.
    # - Else fallback to live camera.
    if explicit_camera:
        use_camera = True
    elif explicit_upload:
        use_camera = False
    else:
        use_camera = (video_path is None and image_path is None)

    if not keep_history:
        reset_runtime_state(hard_reset=True)
    if (not use_camera) and image_path is not None and (uploaded_media_type == 'image' or video_path is None):
        process_image(image_path, fast=fast_mode, keep_history=keep_history)
        return jsonify({"message": "Image processed", "counting": False})

    # Uploaded mode but no playable file (explicit upload with nothing on disk).
    if not use_camera and video_path is None:
        return jsonify({
            "error": "No uploaded media found. Upload a file first, or use live camera."
        }), 400

    source = video_path
    source_type = 'video'
    if use_camera or video_path is None:
        source = 0
        source_type = 'camera'
        uploaded_media_type = 'camera'
    else:
        uploaded_media_type = 'video'

    processing_session_id += 1
    session_id = processing_session_id
    with lock:
        current_stats["mediaType"] = uploaded_media_type
        current_stats["counting"] = True

    processing_active = True
    thread = threading.Thread(target=process_video, args=(source, session_id, source_type))
    thread.daemon = True
    processing_thread = thread
    thread.start()

    return jsonify({"message": "Processing started", "counting": True, "mediaType": uploaded_media_type})

@app.route('/stop', methods=['POST'])
def stop_processing():
    stop_active_worker()
    reset_runtime_state(hard_reset=False)
    return jsonify({"message": "Processing stopped"})

@app.route('/stats', methods=['GET'])
def get_stats():
    with lock:
        return jsonify(current_stats)

@app.route('/threshold', methods=['POST'])
def update_threshold():
    data = request.get_json(silent=True) or {}
    if 'threshold' not in data:
        return jsonify({"error": "Threshold not provided"}), 400
    try:
        t = int(data['threshold'])
    except (TypeError, ValueError):
        return jsonify({"error": "Threshold must be an integer"}), 400
    if t < 1 or t > 100000:
        return jsonify({"error": "Threshold must be between 1 and 100000"}), 400
    with lock:
        current_stats['threshold'] = t
        risk = get_risk_level(current_stats.get('peopleCount', 0), t)
        if current_stats.get('harmfulObjectCount', 0) > 0 or current_stats.get('fireDetected', False):
            risk = 'danger'
        current_stats['riskLevel'] = risk
    return jsonify({"message": "Threshold updated", "threshold": t, "riskLevel": risk})

@app.route('/capacity', methods=['POST'])
def update_capacity():
    global GRID_ROWS, GRID_COLS, PEOPLE_PER_CELL
    data = request.get_json(silent=True) or {}

    rows = data.get("gridRows", GRID_ROWS)
    cols = data.get("gridCols", GRID_COLS)
    ppc = data.get("peoplePerCell", PEOPLE_PER_CELL)

    try:
        rows = int(rows)
        cols = int(cols)
        ppc = float(ppc)
    except (TypeError, ValueError):
        return jsonify({"error": "gridRows/gridCols must be integers and peoplePerCell must be numeric"}), 400

    if rows < 2 or rows > 20 or cols < 2 or cols > 20:
        return jsonify({"error": "gridRows and gridCols must be between 2 and 20"}), 400
    if ppc <= 0 or ppc > 10:
        return jsonify({"error": "peoplePerCell must be > 0 and <= 10"}), 400

    GRID_ROWS = rows
    GRID_COLS = cols
    PEOPLE_PER_CELL = ppc

    with lock:
        current_stats["gridRows"] = GRID_ROWS
        current_stats["gridCols"] = GRID_COLS
        current_stats["estimatedCapacity"] = int(round(GRID_ROWS * GRID_COLS * PEOPLE_PER_CELL))

    return jsonify({
        "message": "Capacity settings updated",
        "gridRows": GRID_ROWS,
        "gridCols": GRID_COLS,
        "peoplePerCell": PEOPLE_PER_CELL,
        "estimatedCapacity": int(round(GRID_ROWS * GRID_COLS * PEOPLE_PER_CELL))
    })

@app.route('/harmful_mode', methods=['POST'])
def update_harmful_mode():
    global HARMFUL_DETECTION_ENABLED
    data = request.get_json(silent=True) or {}
    if "enabled" not in data:
        return jsonify({"error": "enabled flag is required"}), 400
    HARMFUL_DETECTION_ENABLED = bool(data.get("enabled"))
    with lock:
        current_stats["harmfulDetectionEnabled"] = HARMFUL_DETECTION_ENABLED
        if not HARMFUL_DETECTION_ENABLED:
            current_stats["harmfulObjectCount"] = 0
            current_stats["harmfulObjectLabels"] = []
    return jsonify({
        "message": "Harmful object detection mode updated",
        "enabled": HARMFUL_DETECTION_ENABLED
    })

def generate_frames():
    global latest_frame
    last_sent_version = -1
    while True:
        with lock:
            frame_data = latest_frame
            version = current_stats["frameVersion"]
        if frame_data is not None and version != last_sent_version:
            last_sent_version = version
            yield (b'--frame\r\n'
                   b'Content-Type: image/jpeg\r\n'
                   b'Content-Length: ' + str(len(frame_data)).encode() + b'\r\n\r\n' + 
                   frame_data + b'\r\n')
            time.sleep(0.01)
        else:
            time.sleep(0.03)

@app.route('/')
def index():
    return jsonify({
        "status": "Sentinel View Backend is running",
        "api_docs": {
            "/health": "GET - check system health",
            "/stats": "GET - get crowd stats",
            "/start": "POST - start processing video",
            "/start (default)": "Starts live camera unless source='upload'",
            "/stop": "POST - stop processing video",
            "/upload": "POST - upload a video file",
            "/frame": "POST - analyze one live camera frame",
            "/capacity": "POST - update grid/capacity settings",
            "/harmful_mode": "POST - enable/disable harmful object detection",
            "/threshold": "POST - set crowd risk threshold (JSON: {threshold: int})"
        }
    })

@app.route('/video_feed')
def video_feed():
    return Response(generate_frames(), mimetype='multipart/x-mixed-replace; boundary=frame')

@app.route('/latest_frame.jpg')
def latest_frame_image():
    global latest_frame
    with lock:
        if latest_frame is None:
            return jsonify({"error": "No frame available"}), 404
        frame_data = latest_frame
    response = Response(frame_data, mimetype='image/jpeg')
    response.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    response.headers['Pragma'] = 'no-cache'
    response.headers['Expires'] = '0'
    return response

@app.route('/health')
def health():
    with lock:
        return jsonify({
            "status": "healthy",
            "processing": processing_active,
            "counting": current_stats["counting"],
            "mediaType": current_stats["mediaType"]
        })

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    app.run(host='0.0.0.0', port=port, threaded=True)
