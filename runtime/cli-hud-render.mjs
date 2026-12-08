/*
 * Adapted from claude-code-mod-statusline/statusline.js and mod/hooks/format.ts.
 * MIT License
 * Copyright (c) 2026 lurenxing628
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const paint = code => text => text === '' ? '' : `\x1b[22;${code}m${text}\x1b[0m`;
const label = paint('97'), light = paint('37'), green = paint('1;92');
const yellow = paint('1;93'), red = paint('1;91'), blue = paint('1;94');
const magenta = paint('1;95'), cyan = paint('1;96'), orange = paint('1;38;5;208');
const sky = paint('1;38;5;117'), softBlue = paint('1;38;5;111');
const EFFORT_COLORS = {low:'92',medium:'96',high:'93',xhigh:'38;5;208',max:'91'};
const SGR = /\x1b\[[0-9;]*m/g;
const graphemes = new Intl.Segmenter(undefined, {granularity:'grapheme'});
const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
// Dynamic names belong to one terminal line and cannot inject cursor controls.
const name = value => typeof value === 'string' ? value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/[\x00-\x1f\x7f-\x9f]/g,' ').trim() : '';
const wide = cp => cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
  (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) ||
  (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3fffd));
const clusterWidth = text => {
  if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(text)) return 2;
  const character = [...text].find(ch => !/[\p{Mark}\p{Format}]/u.test(ch));
  if (!character) return 0;
  return wide(character.codePointAt(0)) ? 2 : 1;
};

/** Terminal columns, including CJK, combining marks and joined emoji. */
export const cliHudWidth = text => [...graphemes.segment(text.replace(SGR,''))]
  .reduce((sum, item) => sum + clusterWidth(item.segment),0);

function clip(text, columns) {
  if (cliHudWidth(text) <= columns) return text;
  if (columns <= 0) return '';
  let result = '', used = 0;
  for (const token of text.split(/(\x1b\[[0-9;]*m)/)) {
    if (token.startsWith('\x1b[')) { result += token; continue; }
    for (const {segment} of graphemes.segment(token)) {
      const cells = clusterWidth(segment);
      if (used + cells > columns - 1) return `${result}…\x1b[0m`;
      result += segment; used += cells;
    }
  }
  return result;
}

// Elide raw names before coloring so neither a grapheme nor an SGR is split.
function middleName(text,columns) {
  if (cliHudWidth(text) <= columns) return text;
  const clusters = Array.from(graphemes.segment(text),item => item.segment);
  const leftBudget = Math.floor((columns - 1) / 2);
  let left = '', right = '', used = 0;
  for (const cluster of clusters) {
    if (used + clusterWidth(cluster) > leftBudget) break;
    left += cluster;
    used += clusterWidth(cluster);
  }
  for (let index = clusters.length - 1; index >= 0; index--) {
    const cluster = clusters[index], cells = clusterWidth(cluster);
    if (used + cells >= columns) break;
    right = cluster + right;
    used += cells;
  }
  return left + '…' + right;
}

const formatTokens = value => value >= 1e6 ? `${+(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`
  : value >= 1e4 ? `${Math.round(value / 1e3)}k` : value >= 1e3 ? `${+(value / 1e3).toFixed(1)}k` : String(value);
function formatEstimatedTokens(tokens) {
  if (tokens < 1000) return '~' + tokens;
  const millions = tokens >= 1e6, digits = millions ? 2 : 1;
  const value = tokens / (millions ? 1e6 : 1000), scale = 10 ** digits;
  // Go's fmtTokens uses %.1fk / %.2fM. JS toFixed rounds exact ties up.
  // A binary float can be a decimal half-tie only on this power-of-two grid.
  const scaled = value * scale;
  const roundDown = Number.isInteger(value * 2 ** (digits + 1)) && scaled % 2 === 0.5;
  const rounded = roundDown ? Math.floor(scaled) / scale : value;
  return '~' + rounded.toFixed(digits) + (millions ? 'M' : 'k');
}
const formatTotal = value => value >= 999950 ? `${(value / 1e6).toFixed(1)}M`
  : value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
const duration = ms => {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60);
  return seconds < 60 ? `${seconds}s` : minutes < 60 ? `${minutes}m${String(seconds % 60).padStart(2,'0')}s`
    : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2,'0')}m`;
};
const countdown = ms => {
  const minutes = Math.max(0,Math.ceil(ms / 60000)), hours = Math.floor(minutes / 60);
  return minutes < 60 ? `${minutes}m` : hours < 24 ? `${hours}h${String(minutes % 60).padStart(2,'0')}m`
    : `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2,'0')}h`;
};

const FLEX = '\t';
const gapWidth = (parts,gap) => parts.reduce((sum,part) => sum + cliHudWidth(part),0) + Math.max(0,parts.length - 1) * gap;
const figure = (value,color,format = String) => numeric(value) ? color(format(value)) : label('—');

function fit(text,columns) {
  const clipped = clip(text,columns);
  return clipped + ' '.repeat(Math.max(0,columns - cliHudWidth(clipped)));
}

function modelName(value,effort) {
  const text = name(value), suffix = /\s*\((low|medium|high|xhigh|max)\)$/i.exec(text);
  return suffix && suffix[1].toLowerCase() === effort.toLowerCase() ? text.slice(0,suffix.index).trimEnd() : text;
}

// Each matched pair of fields takes the width of its wider row.
function partWidths(rows) {
  const count = rows[0].length;
  return rows.every(parts => parts.length === count)
    ? Array.from({length:count},(_,index) => Math.max(...rows.map(parts => cliHudWidth(parts[index]))))
    : null;
}

function measureColumn(rows,gap) {
  const widths = partWidths(rows);
  return widths ? widths.reduce((sum,width) => sum + width,0) + gap * (widths.length - 1)
    : Math.max(...rows.map(parts => gapWidth(parts,gap)));
}

function layoutColumn(rows,columns,align = 'left') {
  const widths = partWidths(rows);
  return rows.map(parts => {
    const natural = widths ? widths.reduce((sum,width) => sum + width,0) : parts.reduce((sum,part) => sum + cliHudWidth(part),0);
    const between = parts.length - 1, room = Math.max(0,columns - natural);
    const line = parts.map((part,index) => {
      const padding = ' '.repeat(widths ? widths[index] - cliHudWidth(part) : 0);
      // Anchored labels stay at the left edge. Other fields align as a whole.
      const fitted = part.includes(FLEX) ? part.replace(FLEX,' ' + padding)
        : align === 'right' ? padding + part : part + padding;
      return (index && between ? ' '.repeat(Math.floor(room / between) + (index <= room % between ? 1 : 0)) : '') + fitted;
    }).join('');
    return fit(line,columns);
  });
}

function smallNumber(value,precision = 3) {
  for (const [unit,suffix] of [[1e18,'E'],[1e15,'P'],[1e12,'T'],[1e9,'G'],[1e6,'M'],[1e3,'k']]) {
    if (value >= unit) return String(+(value / unit).toPrecision(precision)) + suffix;
  }
  return String(+value.toPrecision(precision));
}

function metric(value,child,color,format,childFormat = format,childColor = color) {
  return figure(value,color,format) + (child === undefined ? '' : light(' (') + figure(child,childColor,childFormat) + light(')'));
}

function speedParts(s,sub,level = 0) {
  const tokenFormat = level < 2 ? formatTotal : level < 4 ? formatTokens : value => smallNumber(value,level === 4 ? 3 : 2);
  const childFormat = level === 1 ? formatTokens : tokenFormat;
  const speedFormat = level < 5 ? value => value.toFixed(1) : value => String(Math.round(value));
  const titles = level >= 3 ? ['入 ','出 ','TPS '] : ['输入 ','输出 ','TPS '];
  return [
    label(titles[0]) + metric(s.input,sub?.inputTokens,blue,tokenFormat,childFormat),
    label(titles[1]) + metric(s.output,sub?.outputTokens,magenta,tokenFormat,childFormat),
    label(titles[2]) + metric(s.tps,sub?.tps,cyan,speedFormat),
  ];
}

function contextMeter(context) {
  const {used,window,compactAt} = context ?? {};
  const pressure = used / (numeric(compactAt) && compactAt > 0 ? compactAt : window || 1);
  const fill = pressure < 0.6 ? green : pressure < 0.85 ? yellow : red;
  const reading = label('上下文 ') + figure(used,fill,context?.isEstimate ? formatEstimatedTokens : formatTokens);
  const capacity = figure(window,softBlue,formatTokens);
  return {reading,capacity,fill,used,window,compactAt,
    hasBar:numeric(used) && numeric(window) && window > 0,
    labelWidth:cliHudWidth(reading) + cliHudWidth(capacity)};
}

function contextPart(meter,columns) {
  const {reading,capacity,fill,used,window,compactAt} = meter;
  const cells = columns - meter.labelWidth - 2;
  if (cells < 4 || !meter.hasBar) {
    const room = columns - meter.labelWidth;
    return room > 0 ? reading + ' '.repeat(room) + capacity : fit(reading + label('/') + capacity,columns);
  }
  const filled = Math.min(cells,Math.round(used / window * cells));
  const run = (from,to) => fill('█'.repeat(Math.max(0,Math.min(to,filled) - from))) +
    light('░'.repeat(Math.max(0,to - Math.max(from,filled))));
  let bar = run(0,cells);
  if (numeric(compactAt) && compactAt > 0) {
    const mark = Math.min(cells - 1,Math.round(compactAt / window * cells)), text = formatTokens(compactAt);
    if (mark + text.length + 1 <= cells) bar = run(0,mark) + orange('┃' + text) + run(mark + text.length + 1,cells);
    else if (mark >= text.length) bar = run(0,mark - text.length) + orange(text + '┃') + run(mark + 1,cells);
    else bar = run(0,mark) + orange('┃') + run(mark + 1,cells);
  }
  return reading + ' ' + bar + ' ' + capacity;
}

function editParts(s) {
  const files = Array.isArray(s.edits?.files) ? s.edits.files.length : s.edits?.files;
  return [
    label('改动') + FLEX + figure(files,blue) + label(' 文件'),
    figure(s.edits?.added,green,value => '+' + value) + ' ' +
      figure(s.edits?.removed,red,value => '-' + value) + label(' 行'),
  ];
}

function workParts(s,sub,level = 0) {
  const hit = numeric(s.input) && s.input > 0 && numeric(s.cacheRead) ? Math.min(100,s.cacheRead / s.input * 100) : null;
  const childHit = sub === undefined ? undefined : numeric(sub.cacheHitRate) ? Math.min(100,sub.cacheHitRate * 100) : null;
  const color = rate => rate >= 80 ? green : rate >= 50 ? yellow : red;
  const precision = level < 3 ? 2 : level === 3 ? 1 : 0;
  const childPrecision = level === 0 ? 2 : level === 1 || level === 3 ? 1 : 0;
  const cache = metric(hit,childHit,color(hit),value => value.toFixed(precision) + '%',
    value => value.toFixed(childPrecision) + '%',color(childHit));
  return [
    label('活跃') + FLEX + figure(s.activeMs,s.isActive ? cyan : softBlue,duration),
    label('缓存 ') + cache,
  ];
}

function quotaParts(title,window,now,compact = false) {
  const remaining = window?.remainingPercent, color = remaining > 50 ? green : remaining > 20 ? yellow : red;
  const parts = [label(title + '剩余') + FLEX + figure(remaining,color,value => Math.floor(value) + '%')];
  if (!compact) parts.push(label('↻') + FLEX + figure(window?.resetsAt,softBlue,value => countdown(value - now)));
  return parts;
}

/** Both rows share a content-sized grid measured in terminal cells. */
export function renderCliHud(snapshot = {},{columns = process.stdout.columns || 160} = {}) {
  const limit = Number.isFinite(columns) ? Math.max(0,Math.floor(columns)) : 160, s = snapshot;
  const sub = limit >= 150 ? s.subagentMetrics ?? undefined : undefined;
  const effort = name(s.effort), model = modelName(s.model,effort) || '—';
  const mode = [paint(EFFORT_COLORS[effort] || '96')(effort),s.fastMode ? yellow('⚡fast') : ''].filter(Boolean).join(' ');
  const modeSuffix = mode ? ' ' + mode : '', modeWidth = cliHudWidth(modeSuffix);
  const latency = label('首字 ') + metric(s.ttftMs,sub?.ttftMs,cyan,value => (value / 1000).toFixed(1) + 's');
  const modelRows = text => [[magenta(text) + modeSuffix],[latency]];
  const project = name(s.project) || '—', branch = name(s.branch) || '—';
  const projectRows = room => [[label('项目'),sky(middleName(project,room))],[label('分支'),green(middleName(branch,room))]];
  const now = s.now ?? Date.now();
  const quotaRows = compact => [quotaParts('5h',s.quota?.fiveHour,now,compact),quotaParts('周',s.quota?.weekly,now,compact)];
  const quota = quotaRows(false);
  const edits = editParts(s);
  const changes = Array.from({length:5},(_,level) => {
    const rows = [edits,workParts(s,sub,level)];
    return {rows,width:measureColumn(rows,level ? 1 : 2)};
  });
  const speeds = Array.from({length:6},(_,level) => {
    const parts = speedParts(s,sub,level);
    return {parts,width:gapWidth(parts,level ? 1 : 4)};
  });
  const context = contextMeter(s.context);
  const contextMinimum = context.labelWidth + 1;
  const projectLabelWidth = cliHudWidth('项目 ');
  const preferred = {
    model:measureColumn(modelRows(model),0),
    context:Math.max(context.hasBar ? context.labelWidth + 2 + 20 : contextMinimum,speeds[0].width),
    changes:changes[0].width,
    project:projectLabelWidth + Math.max(cliHudWidth(project),cliHudWidth(branch)),
    quota:measureColumn(quota,2),
  };
  const separator = light(' 丨 '), separatorWidth = cliHudWidth(separator);
  const keys = Object.keys(preferred);
  let widths;
  // Rebudget after hiding a group: the remaining groups can reclaim its space.
  for (const optional of ['project','changes','model',null]) {
    widths = {...preferred};
    let excess = keys.reduce((sum,key) => sum + widths[key],(keys.length - 1) * separatorWidth) - limit;
    const shrink = (key,minimum) => {
      if (excess <= 0 || !keys.includes(key)) return;
      const take = Math.min(excess,Math.max(0,widths[key] - minimum));
      widths[key] -= take;
      excess -= take;
    };
    shrink('context',Math.max(contextMinimum,gapWidth(speeds[0].parts,1)));
    shrink('project',projectLabelWidth + 5);
    shrink('model',Math.max(cliHudWidth(latency),modeWidth + 5));
    shrink('changes',Math.min(...changes.map(form => form.width)));
    shrink('context',Math.max(contextMinimum,Math.min(...speeds.map(form => form.width))));
    if (excess <= 0 || !optional) break;
    keys.splice(keys.indexOf(optional),1);
  }
  let quotaDisplay = quota;
  if (keys.length === 2 && widths.context + separatorWidth + widths.quota > limit) {
    const available = limit - separatorWidth - widths.quota;
    if (available < contextMinimum) {
      quotaDisplay = quotaRows(true);
      widths.quota = Math.min(limit,measureColumn(quotaDisplay,1));
    }
    widths.context = Math.max(0,limit - separatorWidth - widths.quota);
    if (!widths.context) keys.shift();
  }
  const rendered = keys.map(key => {
    const width = widths[key];
    if (key === 'model') return layoutColumn(modelRows(middleName(model,width - modeWidth)),width);
    if (key === 'project') return layoutColumn(projectRows(width - projectLabelWidth),width);
    if (key === 'changes') return layoutColumn(changes.find(form => form.width <= width).rows,width,'right');
    if (key === 'context') {
      const form = speeds.find(({parts}) => gapWidth(parts,1) <= width) ?? speeds.at(-1);
      return layoutColumn([[contextPart(context,width)],form.parts],width);
    }
    return layoutColumn(quotaDisplay,width);
  });
  return [0,1].map(row => rendered.map(cell => cell[row]).join(separator)).join('\n');
}
