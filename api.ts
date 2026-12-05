const configuredBase = import.meta.env.VITE_API_BASE?.trim();

export function getApiBase(): string {
  if (configuredBase) {
    return configuredBase.replace(/\/+$/, '');
  }
  return '/api';
}

export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${getApiBase()}${normalized}`;
}
