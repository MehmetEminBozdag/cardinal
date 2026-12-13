import type { SearchResponsePayload } from '../types/ipc';
import type { SlabIndex } from '../types/slab';

// Keep ordinary arrays for consumers that slice, concatenate or send IDs back to Tauri.
export function decodeIndices(buffer: ArrayBuffer, offset = 0, count = buffer.byteLength / 4) {
  const values = new DataView(buffer, offset, count * 4);
  const ids = new Array<SlabIndex>(count);
  for (let i = 0; i < count; i++) ids[i] = values.getUint32(i * 4, true) as SlabIndex;
  return ids;
}

export function decodeSearchResponse(
  response: SearchResponsePayload | ArrayBuffer,
): SearchResponsePayload {
  if ('statusCode' in response) return response;
  const count = new DataView(response).getUint32(0, true);
  const details = new Uint8Array(response, 4 + count * 4);
  const header = JSON.parse(new TextDecoder().decode(details));
  return { ...header, results: decodeIndices(response, 4, count) };
}
