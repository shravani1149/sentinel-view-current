import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { CameraFeedPanel } from "@/components/CameraFeedPanel";
import { AppSidebar } from "@/components/AppSidebar";
import type { CrowdData } from "@/hooks/useCrowdData";

function createMockStream(facingMode: "environment" | "user" = "environment") {
  const stop = vi.fn();
  const track = {
    kind: "video",
    label: facingMode === "environment" ? "camera2 0, facing back" : "camera2 1, facing front",
    stop,
    getSettings: () => ({ facingMode }),
  };
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, stop };
}

const baseData: CrowdData = {
  peopleCount: 0,
  instantCount: 0,
  uniqueCount: 0,
  harmfulObjectCount: 0,
  harmfulObjectLabels: [],
  frameVersion: 0,
  threshold: 50,
  riskLevel: "safe",
  counting: false,
  mediaType: null,
  processingSeconds: 0,
  timestamp: "12:00:00",
  trendData: [],
  logs: [],
  alerts: [],
};

describe("Mobile responsiveness and smartphone camera controls", () => {
  beforeEach(() => {
    Object.defineProperty(window, "isSecureContext", {
      writable: true,
      configurable: true,
      value: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      writable: true,
      configurable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders mobile drawer trigger and desktop navigation links", () => {
    render(
      <MemoryRouter>
        <AppSidebar />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText("Open navigation menu")).toBeInTheDocument();
    expect(screen.getAllByText("Dashboard").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Live Feed").length).toBeGreaterThan(0);
  });

  it("starts rear camera by default, switches to front camera while stopping previous tracks, and stops camera cleanly", async () => {
    const rear = createMockStream("environment");
    const front = createMockStream("user");

    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(rear.stream)
      .mockResolvedValueOnce(front.stream);

    const enumerateDevices = vi.fn().mockResolvedValue([
      { kind: "videoinput", deviceId: "rear-id", label: "camera2 0, facing back" },
      { kind: "videoinput", deviceId: "front-id", label: "camera2 1, facing front" },
    ]);

    Object.defineProperty(navigator, "mediaDevices", {
      writable: true,
      configurable: true,
      value: { getUserMedia, enumerateDevices },
    });

    const uploadMedia = vi.fn().mockResolvedValue(true);
    const analyzeFrame = vi.fn().mockResolvedValue(true);
    const startProcessing = vi.fn().mockResolvedValue({ ok: true });
    const stopProcessing = vi.fn().mockResolvedValue(undefined);

    render(
      <CameraFeedPanel
        data={baseData}
        isProcessing={false}
        startProcessing={startProcessing}
        stopProcessing={stopProcessing}
        uploadMedia={uploadMedia}
        analyzeFrame={analyzeFrame}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Start Camera/i }));

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          audio: false,
          video: expect.objectContaining({
            facingMode: { ideal: "environment" },
          }),
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Live Detect: ON/i })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Capture Image/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Switch Camera \(Rear\)/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Switch Camera/i }));

    await waitFor(() => {
      expect(rear.stop).toHaveBeenCalledTimes(1);
      expect(getUserMedia).toHaveBeenLastCalledWith(
        expect.objectContaining({
          video: expect.objectContaining({
            facingMode: { exact: "user" },
          }),
        }),
      );
      expect(screen.getByRole("button", { name: /Switch Camera \(Front\)/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Stop Camera/i }));

    await waitFor(() => {
      expect(front.stop).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: /Start Camera/i })).toBeInTheDocument();
    });
  });

  it("analyzes uploaded images immediately via local detector without slow upload/start round-trips", async () => {
    const uploadMedia = vi.fn().mockResolvedValue(true);
    const analyzeFrame = vi.fn().mockResolvedValue(true);
    const analyzeLocalImage = vi.fn().mockResolvedValue(true);
    const startProcessing = vi.fn().mockResolvedValue({ ok: true });
    const stopProcessing = vi.fn().mockResolvedValue(undefined);

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-image");
    URL.revokeObjectURL = vi.fn();

    try {
      const { container } = render(
        <CameraFeedPanel
          data={baseData}
          isProcessing={false}
          startProcessing={startProcessing}
          stopProcessing={stopProcessing}
          uploadMedia={uploadMedia}
          analyzeFrame={analyzeFrame}
          analyzeLocalImage={analyzeLocalImage}
        />,
      );

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      const imageFile = new File(["img"], "crowd.jpg", { type: "image/jpeg" });
      fireEvent.change(fileInput, { target: { files: [imageFile] } });

      await waitFor(() => {
        expect(analyzeLocalImage).toHaveBeenCalledWith(imageFile);
      });
      expect(uploadMedia).not.toHaveBeenCalled();
      expect(startProcessing).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("continuously analyzes live camera frames directly on the video element without capturing image files", async () => {
    const rear = createMockStream("environment");
    Object.defineProperty(navigator, "mediaDevices", {
      writable: true,
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue(rear.stream),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    });

    const analyzeLiveVideoElement = vi.fn().mockResolvedValue(true);
    const analyzeFrame = vi.fn().mockResolvedValue(true);
    const uploadMedia = vi.fn().mockResolvedValue(true);
    const startProcessing = vi.fn().mockResolvedValue({ ok: true });
    const { container } = render(
      <CameraFeedPanel
        data={baseData}
        isProcessing={false}
        startProcessing={startProcessing}
        stopProcessing={vi.fn()}
        uploadMedia={uploadMedia}
        analyzeFrame={analyzeFrame}
        analyzeLiveVideoElement={analyzeLiveVideoElement}
        variant="monitoring"
      />,
    );

    const videoEl = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(videoEl, "readyState", { value: 4, configurable: true });
    Object.defineProperty(videoEl, "videoWidth", { value: 1280, configurable: true });
    Object.defineProperty(videoEl, "videoHeight", { value: 720, configurable: true });

    await waitFor(() => {
      expect(analyzeLiveVideoElement).toHaveBeenCalledWith(videoEl, "camera");
    });
    expect(analyzeFrame).not.toHaveBeenCalled();
    expect(uploadMedia).not.toHaveBeenCalled();
    expect(startProcessing).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Capture Image/i })).not.toBeInTheDocument();
  });

  it("shows clear messages for permission denied and insecure HTTP contexts", async () => {
    const deniedErr = new DOMException("Permission denied", "NotAllowedError");
    Object.defineProperty(navigator, "mediaDevices", {
      writable: true,
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(deniedErr),
      },
    });

    render(
      <CameraFeedPanel
        data={baseData}
        isProcessing={false}
        startProcessing={vi.fn()}
        stopProcessing={vi.fn()}
        uploadMedia={vi.fn()}
        analyzeFrame={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Start Camera/i }));
    await waitFor(() => {
      expect(screen.getByText(/Camera permission was denied/i)).toBeInTheDocument();
    });

    Object.defineProperty(window, "isSecureContext", {
      writable: true,
      configurable: true,
      value: false,
    });
    fireEvent.click(screen.getByRole("button", { name: /Start Camera/i }));
    await waitFor(() => {
      expect(screen.getByText(/requires HTTPS/i)).toBeInTheDocument();
    });
  });
});
