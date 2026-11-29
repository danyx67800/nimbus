import { Sha256 } from './sha256.js';

interface HashRequest {
  file: File;
}

interface WorkerScope {
  addEventListener(type: 'message', listener: (event: MessageEvent<HashRequest>) => void): void;
  postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

async function hash(file: File): Promise<void> {
  const hasher = new Sha256();
  const reader = file.stream().getReader();
  let read = 0;
  let lastProgress = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hasher.update(value);
    read += value.length;
    const now = performance.now();
    if (now - lastProgress >= 200) {
      lastProgress = now;
      scope.postMessage({ type: 'progress', fraction: file.size === 0 ? 1 : read / file.size });
    }
  }
  scope.postMessage({ type: 'progress', fraction: 1 });
  scope.postMessage({ type: 'done', hash: hasher.hex() });
}

scope.addEventListener('message', (event) => {
  const file = event.data?.file;
  if (!file || typeof file.stream !== 'function') {
    scope.postMessage({ type: 'error', message: 'File non valido' });
    return;
  }
  void hash(file).catch((error: unknown) => {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : 'Hashing non riuscito' });
  });
});
