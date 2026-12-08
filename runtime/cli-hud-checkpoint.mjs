import { fields, first, child, counter } from './cli-hud-proto.mjs';
import { carriedTokens } from './cli-hud-carried.mjs';

const toolSteps = new Set([5,7,8,9,21,25,28,31,33,38,65,73,84,85,86,91,100,127,132]);
const named = (bytes,value) => bytes?.length === value.length && Buffer.from(bytes).equals(Buffer.from(value));

function compactInput(payload) {
  const items = child(fields(payload),19).get(3) ?? [];
  for (const bytes of items) {
    const item = fields(bytes);
    if (item.has(2)) return named(first(child(child(child(item,2),27),1),1),'compact');
    if (Buffer.from(first(item,1) ?? []).toString('utf8').trim()) return false;
  }
  return false;
}

// The native transcript labels the completed checkpoint as manual only when
// the closest preceding substantive step is a structured /compact user input.
function manualCheckpoint(database,idx) {
  const rows = database.prepare('SELECT idx, step_type FROM steps WHERE idx < ? ORDER BY idx DESC');
  for (const row of rows.iterate(idx)) {
    if (row.step_type === 15 || row.step_type === 23) return false;
    if (row.step_type === 14) {
      const user = database.prepare('SELECT step_payload FROM steps WHERE idx = ?').get(row.idx);
      return compactInput(user.step_payload);
    }
    if (toolSteps.has(row.step_type)) {
      const step = database.prepare('SELECT metadata FROM steps WHERE idx = ?').get(row.idx);
      const meta = fields(step.metadata);
      if (![4,29].some(tag => named(first(child(meta,tag),2),'ask_question'))) return false;
    }
  }
  return false;
}

// Native compaction.RequestTokens uses the last retry that reported usage.
function summaryRequest(metadata) {
  for (const retry of (metadata.get(28) ?? []).slice().reverse()) {
    const raw = first(fields(retry),2);
    if (!raw) continue;
    const usage = fields(raw);
    return {input:counter(usage,2) + counter(usage,5),
      summary:counter(usage,10) || Math.max(0,counter(usage,3) - counter(usage,9))};
  }
  return {input:0,summary:0};
}

// CLI ContextModel.collectStats keeps the displayed system/tool categories
// when a checkpoint replaces the conversation. The separate transcript marker
// uses ContextOverheadTokens and counts every non-conversation group.
function retainedOverheads(chat) {
  const usage = child(chat ?? new Map(),4), context = child(child(chat ?? new Map(),9),10);
  const reported = counter(usage,2) + counter(usage,5);
  let system, tools, other = 0, conversation = 0, markerHistory = 0, markerOther = 0;
  for (const raw of child(context,3).get(1) ?? []) {
    const group = fields(raw), type = counter(group,2), count = counter(group,4);
    if (type === 7) {
      conversation = count;
      markerHistory += count;
      continue;
    }
    markerOther += count;
    if (type === 1) {
      // The panel lists flows, skills and subagents separately, and replaces
      // its main system entry if another system group is supplied.
      let listed = 0;
      for (const item of group.get(5) ?? []) {
        const entry = fields(item), label = first(entry,1);
        if (['flows','skills','subagents'].some(key => named(label,key))) listed += counter(entry,3);
      }
      system = count - listed;
      other += listed;
    } else if (type === 2) {
      tools = count;
    } else if (type >= 3 && type <= 10) {
      other += count;
    }
  }
  const inferred = history => history > 0 && reported > history ? reported - history : 0;
  return {
    marker:markerOther || inferred(markerHistory),
    panel:(system ?? 0) + (tools ?? 0) + other +
      (system === undefined && tools === undefined ? inferred(conversation) : 0),
  };
}

export function checkpointContextTokens(database,step,previousChat) {
  const checkpoint = child(fields(step.step_payload),30);
  const meta = fields(step.metadata);
  const request = summaryRequest(meta);
  const carried = carriedTokens(checkpoint);
  const textBytes = [4,5,6].reduce((sum,key) => sum + (first(checkpoint,key)?.byteLength ?? 0),0);
  const summary = !first(checkpoint,16) && !first(checkpoint,17) && request.summary
    ? request.summary : Math.floor(textBytes / 4);
  const overhead = retainedOverheads(previousChat);
  const panel = overhead.panel + summary + carried;
  if (request.input && request.summary && overhead.marker) {
    const marker = overhead.marker + request.summary + carried;
    if (marker !== panel && manualCheckpoint(database,step.idx)) return marker;
  }
  return panel;
}
