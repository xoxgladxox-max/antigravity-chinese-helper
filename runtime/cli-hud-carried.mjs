import { child, fields, first } from './cli-hud-proto.mjs';

const textBytes = (message, ...tags) => tags.reduce((sum, tag) => sum + (first(message, tag)?.byteLength ?? 0), 0);
const repeatedTextBytes = (message, tag) => (message.get(tag) ?? []).reduce((sum, bytes) => sum + bytes.byteLength, 0);

// compaction.CarriedTokens in agy 1.5.18 counts these checkpoint strings in
// bytes. It rounds only after adding all requests and snapshots together.
export function carriedTokens(checkpoint) {
  const captured = checkpoint.get(30); // CapturedUserRequests supersedes UserRequests.
  let bytes = captured?.length
    ? captured.reduce((sum, request) => sum + textBytes(fields(request), 1), 0)
    : repeatedTextBytes(checkpoint, 19);

  for (const artifact of checkpoint.get(14) ?? []) {
    bytes += textBytes(fields(artifact), 1, 3); // name, absolute URI
  }
  for (const snapshot of checkpoint.get(20) ?? []) {
    const agent = fields(snapshot), spec = child(agent, 4), result = child(agent, 5);
    bytes += textBytes(spec, 1, 2) + textBytes(result, 1, 2) + repeatedTextBytes(result, 3);
  }
  for (const task of checkpoint.get(21) ?? []) {
    bytes += textBytes(fields(task), 1, 2, 3, 4, 7); // ID, tool, summary, description, log URI
  }
  return Math.floor(bytes / 4);
}
