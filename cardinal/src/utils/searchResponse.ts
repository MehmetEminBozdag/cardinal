import type { SearchResponsePayload } from '../types/ipc';
import type { ResultIds, SlabIndex } from '../types/slab';

// Both Apple silicon and Intel Macs use the same little-endian u32 layout as Rust.
// Keep the view on the IPC buffer instead of allocating millions of JS numbers.
export function decodeIndices(
  buffer: ArrayBuffer,
  offset = 0,
  count = (buffer.byteLength - offset) / 4,
): ResultIds {
  if (!Number.isInteger(count)) throw new RangeError('Invalid result buffer length');
  return new Uint32Array(buffer, offset, count) as Uint32Array & ResultIds;
}

// Nested typed arrays become JSON objects in Tauri IPC. Materialize only the requested rows.
export function ipcIds(ids: ResultIds, start = 0, end = ids.length): SlabIndex[] {
  if (Array.isArray(ids) && start === 0 && end === ids.length) return ids;
  return Array.prototype.slice.call(ids, start, end);
}

export function decodeSearchResponse(
  response: SearchResponsePayload | ArrayBuffer,
): Omit<SearchResponsePayload, 'results'> & { results: ResultIds } {
  if ('statusCode' in response) return { ...response, results: response.results as SlabIndex[] };
  const count = new DataView(response).getUint32(0, true);
  const details = new Uint8Array(response, 4 + count * 4);
  const header = JSON.parse(new TextDecoder().decode(details));
  return { ...header, results: decodeIndices(response, 4, count) };
}
