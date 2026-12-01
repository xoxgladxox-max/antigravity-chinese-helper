import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture, model, settle, deferred, usage, record, state} from './helpers/metrics-fixture.mjs';

test('paged history counts generators once and averages the last ten completed replies', async t => {
  const records = Array.from({length:14}, (_, index) => record(index));
  records[0].metadata.value = {...records[0].metadata.value,
    usage:usage(10000, 10000, 10000), retryInfos:[{usage:usage(10, 3, 30)}]};
  records[1].metadata.value = {...records[1].metadata.value,
    usage:usage(10000, 10000, 10000), retryInfos:[{usage:usage(9999, 9999, 9999)}, {usage:usage(10, 10, 30)}]};
  const gap = deferred();
  const f = fixture(state('A', 12), {metadata:request => request.generatorMetadataOffset === 12
    ? gap.promise : {generatorMetadata:records.slice(request.generatorMetadataOffset, Math.min(12, request.generatorMetadataOffset + 4))}});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.deepEqual(f.calls.metadata.map(call => call.generatorMetadataOffset), [0, 4, 8]);
  assert.ok(f.calls.metadata.every(call => call.includeMessages === false));
  assert.deepEqual(f.snapshot().metrics, {ttftMs:8000, tps:7.5, samples:10, inputTokens:480, outputTokens:1378, conversationTokens:1858, cacheHitRate:0.75});
  assert.equal(f.snapshot().subagentMetrics, null);

  // Step usage replaces the same generator's counters; it is not another call.
  f.emit(state('A', 12, {stepUsage:usage(20, 300, 40)})); await settle();
  assert.equal(f.snapshot().metrics.conversationTokens, 1878);
  assert.equal(f.snapshot().metrics.cacheHitRate, 370 / 500, 'output tokens do not enter the cache denominator');
  assert.equal(f.calls.metadata.length, 3);

  // Two calls arrive between provider events. Refresh the previous tail at 11,
  // cover both new calls, and coalesce repeated notifications.
  f.emit(state('A', 14)); await settle();
  f.emit(); f.emit(); await settle();
  assert.deepEqual(f.calls.metadata.map(call => call.generatorMetadataOffset), [0, 4, 8, 11, 12]);
  gap.resolve({generatorMetadata:records.slice(12)}); await settle();
  f.emit(); await settle();
  assert.equal(f.calls.metadata.length, 5);
  assert.deepEqual(f.snapshot().metrics, {
    ttftMs:10000, tps:9.5, samples:10, inputTokens:580, outputTokens:2135, conversationTokens:2715, cacheHitRate:430 / 580
  });

  const pending = fixture(state('pending', 1), {metadata:() => ({generatorMetadata:[record(0, {
    streamingDuration:{seconds:0n, nanos:0}
  })]})});
  t.after(() => pending.controller.dispose());
  pending.mount(); await settle();
  assert.equal(pending.snapshot().metrics.samples, 0, 'An unfinished reply is not an averaging sample');
  assert.equal(pending.snapshot().metrics.ttftMs, null);
  assert.equal(pending.snapshot().metrics.tps, null);
});

test('a new generator refreshes the previous unfinished tail before adding its own output', async t => {
  const history = [record(0, {usage:usage(10, 1, 30), streamingDuration:{seconds:0n, nanos:0}})];
  const f = fixture(state('A', 1), {
    metadata:request => ({generatorMetadata:history.slice(request.generatorMetadataOffset)})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().metrics.outputTokens, 1);
  assert.equal(f.snapshot().metrics.samples, 0);
  history[0] = record(0, {usage:usage(10, 1000, 30), streamingDuration:{seconds:3n, nanos:0}});
  history.push(record(1, {usage:usage(10, 20, 30)}));
  f.emit(state('A', 2)); await settle();
  assert.deepEqual(f.calls.metadata.map(call => call.generatorMetadataOffset), [0, 0]);
  assert.equal(f.snapshot().metrics.outputTokens, 1020);
  assert.equal(f.snapshot().metrics.inputTokens, 80);
  assert.equal(f.snapshot().metrics.samples, 2);
  assert.equal(f.snapshot().metrics.tps, (1000 * 1000 / 4500 + 4) / 2);
  f.emit(); await settle();
  assert.equal(f.calls.metadata.length, 2);
});

test('an expanded child step list applies usage immediately and stale metadata cannot replace it', async t => {
  const history = [record(0, {usage:usage(10, 1, 30)})];
  const f = fixture(state('A', 0), {
    childStates:{child:state('child', 1)}, byParent:{A:{child:true}},
    metadata:request => ({generatorMetadata:history.slice(request.generatorMetadataOffset)})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  const expanded = state('child', 1, {stepUsage:usage(20, 500, 60)});
  expanded.trajectorySlice.generatorMetadatasInSlice[0].stepIndices = [0, 1];
  expanded.trajectorySlice.stepsSlice.startIndex = 1;
  expanded.trajectorySlice.totalStepsLength = 2;
  f.emitChild('child', expanded); await settle();
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 500, 'the first event must use the newly associated step');
  assert.equal(f.snapshot().subagentMetrics.tps, 500 * 1000 / 3000);
  assert.equal(f.calls.metadata.length, 1, 'step usage is already available without another request');
  history.push({...record(1, {usage:usage(10, 20, 30)}), stepIndices:[2]});
  const next = state('child', 2);
  next.trajectorySlice.generatorMetadatasInSlice[0].stepIndices = [2];
  next.trajectorySlice.stepsSlice.startIndex = 2;
  next.trajectorySlice.totalStepsLength = 3;
  f.emitChild('child', next); await settle();
  assert.deepEqual(f.calls.metadata.map(call => call.generatorMetadataOffset), [0, 0]);
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 520, 'the old metadata snapshot must not undo the step counters');
  assert.equal(f.snapshot().subagentMetrics.inputTokens, 120);
  assert.equal(f.snapshot().subagentMetrics.tps, (500 * 1000 / 3000 + 4) / 2);
});

test('completion during an in-flight start read queues final usage and timing while the agent remains active', async t => {
  const starting = deferred();
  let requests = 0;
  const f = fixture(state('A', 1), {metadata:() => ++requests === 1 ? starting.promise : {
    generatorMetadata:[record(0, {usage:usage(20, 1000, 60),
      timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:4n, nanos:0}})]
  }});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  const completed = state('A', 1, {stepUsage:usage(20, 1000, 60)});
  completed.trajectorySlice.stepsInSlice[0].metadata.finishedGeneratingAt = {seconds:1n, nanos:0};
  f.emit(completed); await settle();
  assert.equal(f.calls.metadata.length, 1);
  starting.resolve({generatorMetadata:[record(0, {usage:usage(10, 1, 30), streamingDuration:{seconds:0n, nanos:0}})]});
  await settle();
  assert.deepEqual(f.calls.metadata.map(call => call.generatorMetadataOffset), [0, 0]);
  assert.equal(f.snapshot().metrics.outputTokens, 1000);
  assert.equal(f.snapshot().metrics.tps, 200);
  assert.equal(f.snapshot().metrics.samples, 1);
  f.emit({...completed, fullyIdle:true}); await settle();
  assert.equal(f.calls.metadata.length, 2, 'the later idle event must not fetch the same completed call again');
});

test('native cumulative cost takes priority and output subdivisions are not counted twice', async t => {
  const f = fixture(state('A', 1, {costSummary:{total:{cumulativeTotal:{
    input:{tokens:100n}, cacheRead:{tokens:50n}, output:{tokens:200n},
    thinking:{tokens:80n}, response:{tokens:120n}
  }}}}), {metadata:() => ({generatorMetadata:[record(0)]})});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().metrics.conversationTokens, 350);
  assert.equal(f.snapshot().metrics.inputTokens, 150);
  assert.equal(f.snapshot().metrics.outputTokens, 200);
  assert.equal(f.snapshot().metrics.cacheHitRate, 50 / 150);
  const zero = fixture(state('zero',1,{costSummary:{total:{cumulativeTotal:{input:{tokens:0n}}}}}),
    {metadata:() => ({generatorMetadata:[record(0)]})});
  t.after(() => zero.controller.dispose());
  zero.mount(); await settle();
  assert.equal(zero.snapshot().metrics.conversationTokens,0,'an explicit zero cost partition remains authoritative');
});

test('recursive descendants are paged once and stay separate from their parent metrics', async t => {
  const histories = {
    A:[record(0)],
    child:Array.from({length:12}, (_, index) => record(index)),
    grandchild:[record(0, {usage:usage(20, 100, 80),
      timeToFirstToken:{seconds:0n, nanos:500000000}, streamingDuration:{seconds:1n, nanos:500000000}})]
  };
  const f = fixture(state('A', 1, {costSummary:{total:{cumulativeTotal:{
    input:{tokens:9000n}, cacheRead:{tokens:9000n}, output:{tokens:9000n}
  }}}}), {
    childStates:{child:state('child', 12), grandchild:state('grandchild', 1)},
    byParent:{A:{child:true, grandchild:true}, child:{grandchild:true}},
    metadata:request => ({generatorMetadata:histories[request.cascadeId].slice(request.generatorMetadataOffset, request.generatorMetadataOffset + 4)})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.deepEqual(f.snapshot().metrics, {
    ttftMs:1500, tps:1, samples:1, inputTokens:40, outputTokens:3, conversationTokens:43, cacheHitRate:0.75
  }, 'without a native subagent breakdown, the parent must use its own history');
  assert.deepEqual(f.snapshot().subagentMetrics, {
    count:2, ttftMs:80500 / 11, tps:125 / 11, samples:11,
    inputTokens:580, outputTokens:1478, conversationTokens:2058, cacheHitRate:440 / 580
  });
  assert.deepEqual(f.calls.subscribed.sort(), ['child', 'grandchild']);
  assert.deepEqual(f.calls.metadata.filter(call => call.cascadeId === 'child').map(call => call.generatorMetadataOffset), [0, 4, 8]);
  assert.equal(f.calls.metadata.filter(call => call.cascadeId === 'grandchild').length, 1);
  assert.ok(f.calls.metadata.every(call => call.includeMessages === false));
});

test('child provider events and new descendants refresh the aggregate without rereading the full history', async t => {
  const histories = {A:[record(0)], child:[record(0), record(1)], grandchild:[record(0, {usage:usage(5, 6, 5)})]};
  const f = fixture(state('A', 1), {
    childStates:{child:state('child', 1), grandchild:state('grandchild', 1)},
    byParent:{A:{child:true}},
    metadata:request => ({generatorMetadata:histories[request.cascadeId].slice(request.generatorMetadataOffset, request.generatorMetadataOffset + 1)})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().subagentMetrics.inputTokens, 40);
  f.emitChild('child', state('child', 1, {stepUsage:usage(20, 20, 60)})); await settle();
  assert.equal(f.snapshot().subagentMetrics.inputTokens, 80);
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 20);
  f.emitChild('child'); f.emitChild('child'); await settle();
  assert.equal(f.calls.metadata.filter(call => call.cascadeId === 'child').length, 1);
  f.emitChild('child', state('child', 2)); await settle();
  assert.deepEqual(f.calls.metadata.filter(call => call.cascadeId === 'child').map(call => call.generatorMetadataOffset), [0, 0, 1]);
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 30);
  f.setParents({A:{child:true}, child:{grandchild:true}}); await settle();
  assert.equal(f.snapshot().subagentMetrics.count, 2);
  assert.equal(f.snapshot().subagentMetrics.inputTokens, 130);
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 36);
  assert.equal(f.snapshot().subagentMetrics.cacheHitRate, 95 / 130);
  assert.equal(f.snapshot().metrics.outputTokens, 3);
});

test('idle descendants release native state before slow final metadata and reuse confirmed numeric snapshots', async t => {
  const final = deferred();
  const summary = {trajectoryId:'child-trajectory',stepCount:1,notFullyIdle:false,lastModifiedTime:{seconds:1n,nanos:0}};
  const f = fixture(state('A',1), {
    childStates:{child:{...state('child',1),fullyIdle:true}},
    byParent:{A:{child:true}}, summaries:{child:summary},
    metadata:request => request.cascadeId === 'child' ? final.promise : {generatorMetadata:[record(0)]}
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.registryActive.get('child'),0,'the numeric metadata request must not retain an idle trajectory');
  assert.equal(f.childListeners.get('child').size,0);
  assert.equal(f.snapshot().subagentMetrics.inputTokens,null);
  f.emit(); f.emit(); await settle();
  assert.deepEqual(f.calls.subscribed,['child'],'a pending final read must not reacquire the same idle trajectory');
  final.resolve({generatorMetadata:[record(0,{usage:usage(20,30,80)})]}); await settle();
  assert.equal(f.registryActive.get('child'),0);
  assert.equal(f.childListeners.get('child').size,0);
  const metrics = f.snapshot().subagentMetrics;
  assert.equal(metrics.inputTokens,100);
  assert.equal(metrics.outputTokens,30);
  assert.equal(metrics.samples,1);

  f.emit(); f.emit();
  f.setSummary('child',{...summary,annotations:{title:'A renamed child'}});
  await settle();
  f.remount(); await settle();
  assert.deepEqual(f.snapshot().subagentMetrics,metrics);
  f.emit(state('B',1)); await settle();
  f.emit(state('A',1)); await settle();
  assert.deepEqual(f.snapshot().subagentMetrics,metrics);
  assert.deepEqual(f.calls.subscribed,['child'],'unchanged completed summaries must survive updates, remounts, and conversation switches without reacquiring native state');
  assert.deepEqual(f.calls.unsubscribed,['child']);
  assert.equal(f.calls.metadata.filter(call => call.cascadeId === 'child').length,1);
  f.controller.dispose();
  assert.deepEqual(f.calls.unsubscribed,['child'],'disposing a settled numeric snapshot must not unsubscribe twice');
});

test('resumed descendants and changed completed summaries reacquire native state and refresh only the numeric tail', async t => {
  const records = [record(0),record(1)];
  const summary = (active, modified, stepCount) => ({trajectoryId:'child-trajectory',stepCount,
    notFullyIdle:active,lastModifiedTime:{seconds:BigInt(modified),nanos:0}});
  const f = fixture(state('A',1), {
    childStates:{child:{...state('child',1),fullyIdle:true}},
    byParent:{A:{child:true}}, summaries:{child:summary(false,1,1)},
    metadata:request => ({generatorMetadata:request.cascadeId === 'child'
      ? records.slice(request.generatorMetadataOffset, request.generatorMetadataOffset + (request.generatorMetadataOffset === 0 ? 1 : 2))
      : [record(0)]})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.registryActive.get('child'),0);
  assert.equal(f.snapshot().subagentMetrics.outputTokens,3);

  f.emitChild('child',state('child',2));
  f.setSummary('child',summary(true,2,2)); await settle();
  assert.equal(f.registryActive.get('child'),1,'a resumed child needs its live state subscription again');
  assert.deepEqual(f.calls.subscribed,['child','child']);
  assert.equal(f.snapshot().subagentMetrics.outputTokens,13);
  f.emitChild('child',{...state('child',2),fullyIdle:true});
  f.setSummary('child',summary(false,2,2)); await settle();
  assert.equal(f.registryActive.get('child'),0);
  assert.equal(f.childListeners.get('child').size,0);
  assert.equal(f.snapshot().subagentMetrics.outputTokens,13);

  records[1] = record(1,{usage:usage(10,100,30)});
  f.setSummary('child',summary(false,3,2)); await settle();
  assert.deepEqual(f.calls.subscribed,['child','child','child']);
  assert.deepEqual(f.calls.unsubscribed,['child','child','child']);
  assert.equal(f.registryActive.get('child'),0);
  assert.equal(f.snapshot().subagentMetrics.outputTokens,103,'a completed summary revision must refresh its final usage, even without another generator');
  assert.deepEqual(f.calls.metadata.filter(call => call.cascadeId === 'child').map(call => call.generatorMetadataOffset),[0,0,1,1,1]);
});

test('failed final metadata releases idle state and is retried on re-entry or a changed summary', async t => {
  for (const recovery of ['re-entry','summary']) {
    const final = deferred();
    let childReads = 0;
    const summary = modified => ({trajectoryId:'child-trajectory',stepCount:1,notFullyIdle:false,lastModifiedTime:{seconds:BigInt(modified),nanos:0}});
    const f = fixture(state('A',1), {
      childStates:{child:state('child',1)}, byParent:{A:{child:true}},
      summaries:{child:{...summary(1),notFullyIdle:true}},
      metadata:request => request.cascadeId !== 'child' ? {generatorMetadata:[record(0)]}
        : childReads++ === 1 ? final.promise
        : {generatorMetadata:[record(0,{usage:usage(20,childReads > 2 ? 30 : 3,80)})]}
    });
    t.after(() => f.controller.dispose());
    f.mount(); await settle();
    assert.equal(f.snapshot().subagentMetrics.outputTokens,3);
    assert.equal(f.registryActive.get('child'),1);
    f.emitChild('child',{...state('child',1),fullyIdle:true});
    f.setSummary('child',summary(2)); await settle();
    assert.equal(f.registryActive.get('child'),0);
    final.reject(new Error('final metadata unavailable')); await settle();
    assert.equal(f.registryActive.get('child'),0);
    assert.equal(f.childListeners.get('child').size,0);
    assert.deepEqual(f.calls.unsubscribed,['child']);
    assert.equal(f.snapshot().subagentMetrics.outputTokens,3,'a failed final read preserves the last complete display');
    f.emit(); f.emit(); await settle();
    assert.equal(childReads,2,'a failed read must not add a retry loop');
    assert.deepEqual(f.calls.subscribed,['child']);
    if (recovery === 're-entry') {
      f.emit(state('B',1)); await settle();
      f.emit(state('A',1)); await settle();
    } else { f.setSummary('child',summary(3)); await settle(); }
    assert.equal(childReads,3,`${recovery} must not mistake the start snapshot for confirmed final metadata`);
    assert.equal(f.snapshot().subagentMetrics.outputTokens,30);
    assert.equal(f.registryActive.get('child'),0);
    f.remount(); await settle();
    assert.equal(childReads,3,'confirmed recovery can reuse the final numeric snapshot');
  }
});

test('incomplete final metadata releases idle state while preserving complete totals until re-entry', async t => {
  let finish = false;
  const records = [record(0),record(1)];
  const f = fixture(state('A',1), {
    childStates:{child:state('child',1)}, byParent:{A:{child:true}},
    summaries:{child:{stepCount:1,notFullyIdle:true}},
    metadata:request => ({generatorMetadata:request.cascadeId === 'child'
      ? records.slice(request.generatorMetadataOffset,finish ? 2 : 1) : [record(0)]})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().subagentMetrics.outputTokens,3);
  f.emitChild('child',{...state('child',2),fullyIdle:true});
  f.setSummary('child',{stepCount:2,notFullyIdle:false}); await settle();
  assert.equal(f.registryActive.get('child'),0);
  assert.equal(f.snapshot().subagentMetrics.outputTokens,3);
  f.emit(); await settle();
  assert.deepEqual(f.calls.metadata.filter(call => call.cascadeId === 'child').map(call => call.generatorMetadataOffset),[0,0,1]);
  finish = true;
  f.emit(state('B',1)); await settle();
  f.emit(state('A',1)); await settle();
  assert.equal(f.snapshot().subagentMetrics.outputTokens,13);
  assert.equal(f.registryActive.get('child'),0);
});

test('late metadata from a detached idle descendant cannot overwrite a new attachment', async t => {
  const old = deferred(), current = deferred();
  let reads = 0;
  const f = fixture(state('A',1), {
    childStates:{child:{...state('child',1),fullyIdle:true}}, byParent:{A:{child:true}},
    summaries:{child:{stepCount:1,notFullyIdle:false}},
    metadata:request => request.cascadeId === 'child' ? [old,current][reads++].promise : {generatorMetadata:[record(0)]}
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.registryActive.get('child'),0);
  f.emit(state('B',1)); await settle();
  f.emit(state('A',1)); await settle();
  assert.equal(reads,2);
  old.resolve({generatorMetadata:[record(0,{usage:usage(99999,99999,99999)})]}); await settle();
  assert.equal(f.snapshot().subagentMetrics.outputTokens,null);
  current.resolve({generatorMetadata:[record(0)]}); await settle();
  assert.equal(f.snapshot().subagentMetrics.outputTokens,3);
  assert.deepEqual(f.calls.unsubscribed,['child','child']);
});

test('native subagent totals are separated once and do not double count descendant costs', async t => {
  const f = fixture(state('A', 1, {costSummary:{total:{
    cumulativeTotal:{input:{tokens:100n}, cacheRead:{tokens:50n}, output:{tokens:200n}},
    subagent:{input:{tokens:30n}, cacheRead:{tokens:20n}, output:{tokens:80n}}
  }}}), {
    childStates:{child:state('child', 1, {costSummary:{total:{cumulativeTotal:{
      input:{tokens:9000n}, cacheRead:{tokens:9000n}, output:{tokens:9000n}
    }}}}), grandchild:state('grandchild', 1)},
    byParent:{A:{child:true}, child:{grandchild:true}},
    metadata:() => ({generatorMetadata:[record(0)]})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.deepEqual(f.snapshot().metrics, {
    ttftMs:1500, tps:1, samples:1, inputTokens:100, outputTokens:120, conversationTokens:220, cacheHitRate:0.3
  });
  assert.deepEqual(f.snapshot().subagentMetrics, {
    count:2, ttftMs:1500, tps:1, samples:2, inputTokens:50, outputTokens:80, conversationTokens:130, cacheHitRate:0.4
  });
});

test('switching conversations releases descendants and ignores late results after switching or disposal', async t => {
  const old = deferred(), current = deferred(), late = deferred();
  const f = fixture(state('A', 1), {
    childStates:{oldChild:state('oldChild', 1), newChild:state('newChild', 1)},
    byParent:{A:{oldChild:true}, B:{newChild:true}},
    metadata:request => request.cascadeId === 'oldChild' ? old.promise : request.cascadeId === 'newChild'
      ? request.generatorMetadataOffset === 0 ? current.promise : late.promise
      : {generatorMetadata:[record(0)]}
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.childListeners.get('oldChild').size, 1);
  f.emit(state('B', 1)); await settle();
  assert.equal(f.childListeners.get('oldChild').size, 0);
  assert.equal(f.registryActive.get('oldChild'), 0);
  assert.equal(f.registryActive.get('newChild'), 1);
  assert.equal(f.storeListeners.size, 1);
  old.resolve({generatorMetadata:[record(0, {usage:usage(99999, 99999, 99999)})]}); await settle();
  assert.equal(f.snapshot().subagentMetrics.count, 1);
  assert.equal(f.snapshot().subagentMetrics.inputTokens, null);
  current.resolve({generatorMetadata:[record(0, {usage:usage(1, 2, 3)})]}); await settle();
  assert.equal(f.snapshot().subagentMetrics.inputTokens, 4);
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 2);
  assert.equal(f.snapshot().metrics.outputTokens, 3);
  f.emitChild('newChild', state('newChild', 2)); await settle();
  const retainedChildListener = [...f.childListeners.get('newChild')][0];
  f.controller.dispose();
  const writes = f.view.updates.length;
  assert.equal(f.listeners.size, 0);
  assert.equal(f.storeListeners.size, 0);
  assert.equal(f.childListeners.get('newChild').size, 0);
  assert.equal(f.registryActive.get('newChild'), 0);
  retainedChildListener();
  late.resolve({generatorMetadata:[record(1)]}); await settle();
  assert.equal(f.view.updates.length, writes);
});

test('a reused provider isolates old successes and failures from the next conversation', async t => {
  for (const outcome of ['resolve', 'reject']) {
    const old = deferred(), current = deferred();
    const f = fixture(state('A', 2), {metadata:request => request.cascadeId === 'A' ? old.promise : current.promise});
    t.after(() => f.controller.dispose());
    f.mount(); await settle();
    f.emit(state('B', 1)); await settle();
    assert.equal(f.snapshot().metrics.conversationTokens, null);
    if (outcome === 'resolve') old.resolve({generatorMetadata:[record(0, {usage:usage(99999, 99999, 99999)})]});
    else old.reject(new Error('old conversation request failed'));
    await settle();
    assert.deepEqual(f.calls.metadata.map(call => [call.cascadeId, call.generatorMetadataOffset]), [['A', 0], ['B', 0]]);
    assert.equal(f.snapshot().metrics.conversationTokens, null);
    assert.equal(f.snapshot().snapshotLabel, '等待本次调用数据', `old ${outcome} must not change the new conversation's status`);
    current.resolve({generatorMetadata:[record(0, {
      usage:usage(1, 2, 3), timeToFirstToken:{seconds:0n, nanos:250000000}, streamingDuration:{seconds:1n, nanos:0}
    })]});
    await settle();
    assert.deepEqual(f.snapshot().metrics, {ttftMs:250, tps:1.6, samples:1, inputTokens:4, outputTokens:2, conversationTokens:6, cacheHitRate:0.75});
    f.controller.dispose();
  }
});

test('dispose unsubscribes and suppresses queued and late async view writes', async () => {
  const metadata = deferred(), catalog = deferred(), config = deferred();
  const f = fixture(state('A', 1), {metadata:() => metadata.promise, catalog:() => catalog.promise, config:() => config.promise});
  f.mount(); await settle();
  const retainedListener = [...f.listeners][0];
  f.emit();
  f.controller.dispose();
  const writes = f.view.updates.length;
  assert.equal(f.listeners.size, 0);
  assert.equal(f.view.disposed, true);
  retainedListener();
  metadata.resolve({generatorMetadata:[record(0)]});
  catalog.resolve({models:{}}); config.resolve({cascadeConfig:{}});
  await settle();
  assert.equal(f.view.updates.length, writes);
  assert.equal(f.calls.metadata.length, 1);
  assert.equal(f.controller.size, 0);
});

test('returning to a cached conversation restores complete metrics and refreshes its unfinished tail', async t => {
  const history = [record(0),record(1),record(2)];
  const refresh = deferred();
  let revisiting = false;
  const f = fixture(state('A',3), {metadata:request => request.cascadeId === 'B'
    ? {generatorMetadata:[record(0)]} : revisiting ? refresh.promise
      : {generatorMetadata:history.slice(request.generatorMetadataOffset)}});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  f.emit(state('A',3,{stepUsage:usage(20,300,40)})); await settle();
  const before = f.snapshot().metrics;
  assert.equal(before.outputTokens,313);
  f.emit(state('B',1)); await settle();
  history[2] = record(2,{usage:usage(20,1000,40)});
  history.push(record(3,{usage:usage(10,20,30)}));
  revisiting = true;
  f.emit(state('A',4,{costSummary:{total:{cumulativeTotal:{}}}})); await settle();
  assert.deepEqual(f.calls.metadata.map(call => [call.cascadeId,call.generatorMetadataOffset]),[['A',0],['B',0],['A',2]]);
  assert.deepEqual(f.snapshot().metrics,before,'an incomplete refresh cannot replace the complete snapshot with native default zeroes');
  refresh.resolve({generatorMetadata:history.slice(2)}); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,1033,'a cached fromStep flag cannot hide the final usage of the previous tail');
  assert.equal(f.snapshot().metrics.samples,4);
});

test('numeric history survives view replacement and provider rebinding while backend clients stay isolated', async t => {
  const history = [record(0),record(1),record(2)], tails = [deferred(),deferred()];
  const pending = [...tails];
  const f = fixture(state('A',3), {metadata:request => request.generatorMetadataOffset === 0
    ? {generatorMetadata:history} : pending.shift()?.promise ?? {generatorMetadata:history.slice(2)}});
  const other = fixture(state('A',3), {metadata:() => ({generatorMetadata:history.map((value,index) => record(index,{usage:usage(100,900,200)}))})});
  t.after(() => { f.controller.dispose(); other.controller.dispose(); });
  f.mount(); await settle();
  const metrics = f.snapshot().metrics, oldView = f.view;
  f.remount(); await settle();
  assert.equal(oldView.disposed,true);
  assert.notEqual(f.view,oldView);
  assert.equal(f.listeners.size,1,'only the replacement view owns a subscription');
  assert.deepEqual(f.snapshot().metrics,metrics);
  tails[0].resolve({generatorMetadata:history.slice(2)}); await settle();
  f.rebindProvider(); await settle();
  assert.deepEqual(f.snapshot().metrics,metrics);
  assert.equal(f.listeners.size,1);
  tails[1].resolve({generatorMetadata:history.slice(2)}); await settle();
  f.useClient(other.client); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,2700);
  assert.deepEqual(other.calls.metadata.map(call => call.generatorMetadataOffset),[0]);
  f.useClient(f.client);
  assert.deepEqual(f.snapshot().metrics,metrics,'restoring the first backend does not borrow the second backend statistics');
  await settle();
  assert.deepEqual(f.calls.metadata.map(call => call.generatorMetadataOffset),[0,2,2,2]);
});

test('unknown provider snapshots retain the DOM target cache while loaded rollback and trajectory replacement invalidate it', async t => {
  const unknown = fixture({conversationId:'unknown'});
  t.after(() => unknown.controller.dispose());
  unknown.mount(); await settle();
  assert.equal(unknown.snapshot().metrics.inputTokens,null);
  assert.equal(unknown.snapshot().metrics.outputTokens,null);
  unknown.emit(state('unknown',0)); await settle();
  assert.equal(unknown.snapshot().metrics.inputTokens,0,'a loaded empty trajectory is a real zero');

  const rolledBack = deferred(), replaced = deferred();
  let phase = 'initial';
  const withTrajectory=(id,generation,trajectoryId)=>{
    const value=state(id,generation); value.trajectorySlice.trajectoryId=trajectoryId; return value;
  };
  const f = fixture(withTrajectory('A',2,'trajectory-A'), {metadata:request => request.cascadeId === 'B'
    ? {generatorMetadata:[record(0)]} : phase === 'initial' ? {generatorMetadata:[record(0),record(1)]}
      : phase === 'rollback' ? rolledBack.promise : replaced.promise});
  t.after(() => f.controller.dispose());
  f.mount(); await settle(); const a = f.snapshot().metrics;
  f.emit(withTrajectory('B',1,'trajectory-B')); await settle(); const b = f.snapshot().metrics;
  f.emit({conversationId:'A'}); await settle();
  assert.deepEqual(f.snapshot().metrics,a);
  f.emit({},'B'); await settle();
  assert.deepEqual(f.snapshot().metrics,b,'a temporarily missing provider ID uses the target DOM conversation');
  f.emit(withTrajectory('A',2,'trajectory-A'),'B'); await settle();
  assert.deepEqual(f.snapshot().metrics,b,'the old provider cannot contribute statistics to the new DOM target');
  phase='rollback'; f.emit(withTrajectory('A',1,'trajectory-A')); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,null);
  rolledBack.resolve({generatorMetadata:[record(0,{usage:usage(1,2,3)})]}); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,2);
  phase='replacement'; f.emit(withTrajectory('A',1,'trajectory-A-new')); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,null);
  replaced.resolve({generatorMetadata:[record(0,{usage:usage(5,6,7)})]}); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,6);
  assert.deepEqual(f.calls.metadata.filter(call => call.cascadeId === 'A').map(call => call.generatorMetadataOffset),[0,0,0]);
});

test('child hydration publishes complete aggregates and restores child cursors on return', async t => {
  const histories = {one:[record(0),record(1),record(2)],two:[record(0),record(1),record(2)]};
  const first = {one:deferred(),two:deferred()}, refresh = {one:deferred(),two:deferred()};
  let revisiting = false;
  const f = fixture(state('A',0), {childStates:{one:state('one',3),two:state('two',3)},byParent:{A:{one:true,two:true}},
    metadata:request => (revisiting ? refresh : first)[request.cascadeId].promise});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  first.one.resolve({generatorMetadata:histories.one}); await settle();
  assert.equal(f.snapshot().subagentMetrics.ttftMs,null);
  assert.equal(f.snapshot().subagentMetrics.tps,null);
  assert.equal(f.snapshot().subagentMetrics.samples,0);
  first.two.resolve({generatorMetadata:histories.two}); await settle();
  const complete = f.snapshot().subagentMetrics;
  assert.equal(complete.outputTokens,68);
  f.emit(state('B',0)); await settle();
  assert.equal(f.registryActive.get('one'),0);
  assert.equal(f.registryActive.get('two'),0);
  for (const id of ['one','two']) {
    histories[id].push(record(3)); f.emitChild(id,state(id,4));
  }
  revisiting = true;
  f.emit(state('A',0,{costSummary:{total:{subagent:{}}}})); await settle();
  assert.deepEqual(f.snapshot().subagentMetrics,complete);
  assert.deepEqual(f.calls.metadata.map(call => [call.cascadeId,call.generatorMetadataOffset]),[['one',0],['two',0],['one',2],['two',2]]);
  refresh.one.resolve({generatorMetadata:histories.one.slice(2)}); await settle();
  assert.deepEqual(f.snapshot().subagentMetrics,complete,'one completed child cannot publish a partial aggregate average');
  refresh.two.resolve({generatorMetadata:histories.two.slice(2)}); await settle();
  assert.equal(f.snapshot().subagentMetrics.outputTokens,140);
  assert.equal(f.snapshot().subagentMetrics.samples,8);
  assert.equal(f.snapshot().subagentMetrics.tps,2.5);
});

test('a late response from the previous attachment cannot overwrite a returned conversation cache', async t => {
  const old = deferred(), current = deferred(), tail = deferred();
  let reads = 0;
  const f = fixture(state('A',2), {metadata:request => request.cascadeId === 'B'
    ? {generatorMetadata:[record(0)]} : [old,current,tail][reads++].promise});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  f.emit(state('B',1)); await settle();
  f.emit(state('A',2)); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,null);
  const records = [record(0,{usage:usage(1,2,3)}),record(1,{usage:usage(4,5,6)})];
  current.resolve({generatorMetadata:records}); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,7);
  old.resolve({generatorMetadata:[record(0,{usage:usage(99999,99999,99999)})]}); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,7);
  f.emit(state('B',1)); await settle();
  f.emit(state('A',2)); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,7,'the passive cache also retains the current attachment result');
  assert.deepEqual(f.calls.metadata.filter(call => call.cascadeId === 'A').map(call => call.generatorMetadataOffset),[0,0,1]);
  tail.resolve({generatorMetadata:records.slice(1)}); await settle();
  assert.equal(f.snapshot().metrics.outputTokens,7);
});

test('selecting a newly available model refreshes the shared catalog and enables persisted limits', async t => {
  const carbon = 1427;
  const oldModel = {model, maxTokens:1048576, maxOutputTokens:65536, displayName:'Gemini Fixture'};
  const carbonModel = {model:carbon, maxTokens:1048576, maxOutputTokens:262144, displayName:'Gemini 4 Carbon (High)',
    modelExperiments:{experiments:{CASCADE_USE_EXPERIMENT_CHECKPOINTER:{value:{case:'stringValue',
      value:JSON.stringify({enabled:true, max_token_limit:'256000', use_model_reported_token_count:true})}}}}};
  const pending = deferred();
  const f = fixture(state('A', 0), {catalog:request => request.forceRefresh ? pending.promise : {models:{fixture:oldModel}}});
  delete f.client.getResolvedCascadeConfig;
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  f.select(carbon, 'Gemini 4 Carbon (High)'); await settle();
  f.mount(); f.emit(); await settle();
  assert.deepEqual(f.calls.catalogRequests, [{forceRefresh:false}, {forceRefresh:true}]);
  pending.resolve({response:{models:{fixture:oldModel, 'gemini-4-carbon-high':carbonModel}}});
  await settle();
  assert.equal(f.snapshot().contextSetting.modelKey, String(carbon));
  assert.equal(f.snapshot().contextSetting.defaultLimit, 256000);
  assert.equal(f.snapshot().modelCapacity, 1048576);
  assert.equal(await f.setLimit(500000), true);
  assert.equal(f.storage['antigravityChineseHelper.contextLimit.1427'], '500000');
  for (const method of ['sendUserCascadeMessage', 'sendAllQueuedMessages']) {
    await f.client[method]({cascadeId:'A', cascadeConfig:{plannerConfig:{planModel:carbon}}});
    assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
  }
  f.select(model); await settle();
  assert.equal(f.snapshot().contextSetting.customLimit, null, 'the new model preference must not affect the previous model');
  f.select(carbon); await settle();
  assert.equal(f.snapshot().contextSetting.customLimit, 500000);
  assert.equal(f.calls.catalog, 2, 'known models and provider events reuse the refreshed catalog');
});

test('a missing model refreshes once per selection and can be discovered on a later selection', async t => {
  let available = false;
  const f = fixture(state('A', 0), {catalog:() => ({models:{
    fixture:{model, maxTokens:1048576, maxOutputTokens:65536},
    ...(available ? {carbon:{model:1427, maxTokens:1048576, maxOutputTokens:262144}} : {})
  }})});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  f.select(1427); await settle();
  f.mount(); f.emit(); await settle();
  assert.equal(f.calls.catalog, 2, 'an unavailable model must not cause a refresh loop');
  assert.equal(f.snapshot().contextSetting, null);
  available = true;
  f.select(model); await settle();
  f.select(1427); await settle();
  assert.equal(f.calls.catalog, 3);
  assert.equal(f.snapshot().contextSetting.modelKey, '1427');
});

test('context limit changes both send paths while preserving requests and actual history', async t => {
  let actualBudget = 256000;
  const f = fixture(state('A', 1), {metadata:request => ({generatorMetadata:[record(request.generatorMetadataOffset, {
    chatStartMetadata:{contextWindowMetadata:{maxContextTokens:actualBudget}}
  })]})});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  await f.setLimit(500000); await settle();
  assert.equal(f.snapshot().contextSetting.customLimit, 500000);
  assert.equal(f.snapshot().contextSetting.effectiveLimit, 500000);
  assert.equal(f.snapshot().maxContext, 256000, 'saving a future budget must not rewrite the last model call');
  const request = {cascadeId:'A', cascadeConfig:{
    plannerConfig:{planModel:model, maxOutputTokens:65536},
    checkpointConfig:{enabled:true, tokenThreshold:50000},
    unrelated:'keep'
  }, items:[{text:'unchanged'}]};
  const requestPrototype = {nativeRequestDefault:0}, cascadePrototype = {nativeCascadeDefault:0}, checkpointPrototype = {nativeCheckpointDefault:0};
  Object.setPrototypeOf(request, requestPrototype);
  Object.setPrototypeOf(request.cascadeConfig, cascadePrototype);
  Object.setPrototypeOf(request.cascadeConfig.checkpointConfig, checkpointPrototype);
  const before = structuredClone(request), options = {signal:'sentinel'};
  assert.equal(await f.client.sendUserCascadeMessage(request, options), 'message-result');
  assert.equal(await f.client.sendAllQueuedMessages(request, options), 'queued-result');
  assert.deepEqual(structuredClone(request), before);
  for (const call of f.calls.sent) {
    assert.equal(call.receiver, f.client);
    assert.equal(call.options, options);
    assert.equal(call.request.items, request.items);
    assert.equal(call.request.cascadeConfig.plannerConfig, request.cascadeConfig.plannerConfig);
    assert.equal(call.request.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
    assert.equal(call.request.cascadeConfig.checkpointConfig.tokenThreshold, 50000);
    assert.equal(call.request.cascadeConfig.unrelated, 'keep');
    assert.equal(Object.getPrototypeOf(call.request), requestPrototype);
    assert.equal(Object.getPrototypeOf(call.request.cascadeConfig), cascadePrototype);
    assert.equal(Object.getPrototypeOf(call.request.cascadeConfig.checkpointConfig), checkpointPrototype);
  }
  assert.ok(f.calls.saved.length > 0);
  actualBudget = 500000;
  f.emit(state('A', 2)); await settle();
  assert.equal(f.snapshot().maxContext, 500000);
  assert.equal(f.snapshot().compactionReference, 500000, 'a real expanded call must not show the old default checkpoint budget');
});

test('context preferences survive reload, stay model-specific, and restore cleanly', async t => {
  const f = fixture(state('A', 0));
  const original = f.client.sendUserCascadeMessage, originalQueued = f.client.sendAllQueuedMessages;
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  const request = {cascadeId:'A', cascadeConfig:{plannerConfig:{planModel:model}}};
  await f.client.sendUserCascadeMessage(request);
  assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 256000, 'the resolved default is explicit for message consumption');
  await f.setLimit(500000); await settle();
  const other = {cascadeId:'other', cascadeConfig:{plannerConfig:{planModel:1402}}};
  await f.client.sendUserCascadeMessage(other);
  assert.equal(f.calls.sent.at(-1).request, other, 'a Gemini preference must not lower a different model');

  const iframeWindow = new Proxy({}, {
    get(_target,key,receiver) {
      if (key === 'window') return receiver;
      throw new DOMException('Blocked a cross-origin frame','SecurityError');
    },
    getOwnPropertyDescriptor() { throw new DOMException('Blocked a cross-origin frame','SecurityError'); }
  });
  const loaded = fixture(state('B', 0), {stored:f.storage,windowGlobals:{iframeWindow}});
  t.after(() => loaded.controller.dispose());
  loaded.mount(); await settle();
  assert.equal(loaded.snapshot().contextSetting.customLimit, 500000);
  await loaded.client.sendUserCascadeMessage({...request, cascadeId:'B'});
  assert.equal(loaded.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(loaded.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.$typeName, 'exa.cortex_pb.CheckpointConfig');
  assert.equal(loaded.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.tokenThreshold, 0, 'new checkpoint messages retain native scalar defaults');

  await f.setLimit(null); await settle();
  assert.equal(f.snapshot().contextSetting.customLimit, null);
  assert.equal(f.snapshot().contextSetting.effectiveLimit, 256000);
  await f.client.sendUserCascadeMessage(request);
  assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
  assert.equal(Object.keys(f.storage).length, 0);
  f.controller.dispose();
  assert.equal(f.client.sendUserCascadeMessage, original);
  assert.equal(f.client.sendAllQueuedMessages, originalQueued);
});

test('the first send waits for persisted context preferences to finish loading', async t => {
  const seed = fixture(state('seed', 0));
  seed.mount(); await settle();
  await seed.setLimit(500000); await settle();
  const saved = {...seed.storage};
  seed.controller.dispose();
  const loaded = deferred();
  const f = fixture(state('A', 0), {load:() => loaded.promise});
  t.after(() => f.controller.dispose());
  f.mount();
  const sent = f.client.sendUserCascadeMessage({cascadeId:'A', cascadeConfig:{plannerConfig:{planModel:model}}});
  await settle();
  assert.equal(f.calls.sent.length, 0);
  loaded.resolve(saved);
  await sent; await settle();
  assert.equal(f.calls.sent[0].request.cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
});

test('the first default send waits for its existing baseline even while the numeric model catalog is loading', async t => {
  for (const [catalogPending, limit] of [[false,256000],[true,256000],[true,null]]) {
    const baseline = deferred(), models = deferred();
    const f = fixture(state('A', 0), {
      config:() => baseline.promise,
      ...(catalogPending ? {catalog:() => models.promise} : {})
    });
    t.after(() => f.controller.dispose());
    f.mount(); await settle();
    const explicit = {cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model},checkpointConfig:{maxTokenLimit:320000}}};
    await f.client.sendUserCascadeMessage(explicit);
    assert.equal(f.calls.sent[0].request, explicit, 'an explicit budget does not wait for the default lookup');
    const requests = ['sendUserCascadeMessage','sendAllQueuedMessages'].map(method => ({method,
      request:{cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model}}}}));
    const pending = requests.map(({method,request}) => f.client[method](request));
    await settle();
    assert.equal(f.calls.sent.length, 1, 'a missing persisted override cannot let the old backend budget survive the first send');
    assert.equal(f.calls.config, 1, 'sending reuses the lookup already started by the selector');
    baseline.resolve({cascadeConfig:{checkpointConfig:{enabled:true,maxTokenLimit:limit},plannerConfig:{maxOutputTokens:65536}}});
    await Promise.all(pending);
    if (limit === null) {
      for (const [index,call] of f.calls.sent.slice(1).entries()) {
        assert.equal(call.request, requests[index].request, 'a resolved unknown default keeps the request intact and allows sending');
      }
    } else assert.deepEqual(f.calls.sent.slice(1).map(call => call.request.cascadeConfig.checkpointConfig.maxTokenLimit), [limit,limit]);
    models.resolve({models:{fixture:{model,maxTokens:1048576,maxOutputTokens:65536}}});
    await settle();
  }
});

test('a named model catalog failure cannot silently send without its persisted custom budget', async t => {
  const f = fixture(state('A',0), {
    stored:{'antigravityChineseHelper.contextLimit.1417':'512000'},
    catalog:() => Promise.reject(new Error('catalog offline'))
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  await assert.rejects(f.client.sendUserCascadeMessage({cascadeId:'A',cascadeConfig:{plannerConfig:{modelName:'fixture'}}}), /catalog offline/);
  assert.equal(f.calls.sent.length, 0, 'failed model identity resolution must preserve the saved-budget contract');
});

test('context limit reports the backend clamp instead of inventing model capacity', async t => {
  const f = fixture(state('A', 0), {
    catalog:() => ({models:{small:{model, maxTokens:131072, maxOutputTokens:32768, displayName:'Small Fixture'}}}),
    config:request => ({cascadeConfig:{
      checkpointConfig:{enabled:true, maxTokenLimit:Math.min(request?.overrideConfig?.checkpointConfig?.maxTokenLimit ?? 80000, 98304)},
      plannerConfig:{maxOutputTokens:32768}
    }})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  await f.setLimit(500000); await settle();
  assert.equal(f.snapshot().contextSetting.effectiveLimit, 98304);
  assert.equal(f.snapshot().modelCapacity, 131072);
  assert.equal(f.snapshot().contextSetting.maxLimit, 98304);
});

test('new servers read catalog checkpoint budgets and retain both send overrides without the removed resolver', async t => {
  const f = fixture(state('A', 1), {
    stored:{'antigravityChineseHelper.contextLimit.1417':'500000'},
    metadata:() => ({generatorMetadata:[record(0, {chatStartMetadata:{contextWindowMetadata:{maxContextTokens:400000}}})]}),
    catalog:() => ({models:{fixture:{model, maxTokens:1048576, maxOutputTokens:65536, displayName:'Gemini Fixture',
      modelExperiments:{experiments:{CASCADE_USE_EXPERIMENT_CHECKPOINTER:{value:{case:'stringValue', value:JSON.stringify({
        enabled:true, max_token_limit:'256000', use_model_reported_token_count:false, session_summary_prompt_override:'not retained'
      })}}}}
    }}})
  });
  delete f.client.getResolvedCascadeConfig;
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().contextSetting.error, null);
  assert.equal(f.snapshot().contextSetting.defaultLimit, 256000);
  assert.equal(f.snapshot().contextSetting.customLimit, 500000);
  assert.equal(f.snapshot().contextSetting.effectiveLimit, 500000);
  assert.equal(f.snapshot().contextSetting.maxLimit, 1032192, 'native defaults reserve 16384 output tokens rather than the catalog output ceiling');
  assert.equal(f.snapshot().outputReserve, 16384);
  assert.equal(f.snapshot().compactionBasisLabel, '后端估算');
  assert.equal(f.snapshot().compactionReference, 400000, 'the actual call budget takes priority over the catalog default and future preference');
  assert.equal(await f.setLimit(600000), true);
  assert.equal(f.snapshot().maxContext, 400000);
  assert.equal(f.snapshot().compactionReference, 400000, 'editing a future budget must not rewrite the actual call');
  const request = {cascadeId:'A', cascadeConfig:{plannerConfig:{planModel:model}}};
  await f.client.sendUserCascadeMessage(request);
  await f.client.sendAllQueuedMessages(request);
  assert.ok(f.calls.sent.every(call => call.request.cascadeConfig.checkpointConfig.maxTokenLimit === 600000));
  assert.equal(f.calls.config, 0);
  assert.equal(await f.setLimit(2000000), true);
  assert.equal(f.snapshot().contextSetting.effectiveLimit, 1032192);
  assert.equal(await f.setLimit(null), true);
  assert.equal(f.snapshot().contextSetting.effectiveLimit, 256000);
  await f.client.sendUserCascadeMessage(request);
  assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
});

test('an unknown backend default does not prevent removing a saved context override', async t => {
  const f = fixture(state('A', 0), {stored:{'antigravityChineseHelper.contextLimit.1417':'500000'}});
  delete f.client.getResolvedCascadeConfig;
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().contextSetting.defaultLimit, null);
  assert.equal(f.snapshot().contextSetting.error, null);
  assert.equal(f.snapshot().contextSetting.customLimit, 500000);
  assert.equal(f.snapshot().compactionBasisLabel, null, 'an absent checkpoint experiment does not establish a token-count source');
  assert.equal(await f.setLimit(null), true);
  assert.equal(f.snapshot().contextSetting.customLimit, null);
  assert.equal(Object.keys(f.storage).length, 0);
  assert.match(f.snapshot().contextSetting.message, /默认额度未知/);
  const request = {cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model}}};
  await f.client.sendUserCascadeMessage(request);
  assert.equal(f.calls.sent.at(-1).request, request, 'an unknown default is never invented or allowed to block sending');
});

test('failed context configuration or persistence leaves the previous sending budget intact', async t => {
  for (const failure of ['resolve', 'save']) {
    let fail = false;
    const f = fixture(state('A', 0), {
      config:request => {
        if (fail && failure === 'resolve' && request?.overrideConfig?.checkpointConfig) throw new Error('config unavailable');
        return {cascadeConfig:{checkpointConfig:{enabled:true, maxTokenLimit:request?.overrideConfig?.checkpointConfig?.maxTokenLimit ?? 256000}, plannerConfig:{maxOutputTokens:65536}}};
      },
      save:() => { if (fail && failure === 'save') throw new Error('disk unavailable'); }
    });
    t.after(() => f.controller.dispose());
    f.mount(); await settle();
    await f.setLimit(400000); await settle();
    fail = true;
    await f.setLimit(500000).catch(() => {}); await settle();
    assert.equal(f.snapshot().contextSetting.customLimit, 400000);
    assert.ok(f.snapshot().contextSetting.error, 'the editing card must explain a failed apply');
    await f.client.sendUserCascadeMessage({cascadeId:'A', cascadeConfig:{plannerConfig:{planModel:model}}});
    assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 400000);
  }
});

test('a late context query cannot apply a previous model preference to the newly selected model', async t => {
  const pending = deferred();
  const f = fixture(state('A', 0), {config:request => {
    if (request?.overrideConfig?.checkpointConfig?.maxTokenLimit === 500000) return pending.promise;
    return {cascadeConfig:{checkpointConfig:{enabled:true, maxTokenLimit:256000}, plannerConfig:{maxOutputTokens:65536}}};
  }});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  const applying = f.setLimit(500000);
  await settle();
  f.select(1402, 'Claude Fixture'); await settle();
  pending.resolve({cascadeConfig:{checkpointConfig:{enabled:true, maxTokenLimit:500000}, plannerConfig:{maxOutputTokens:65536}}});
  await applying; await settle();
  assert.equal(f.snapshot().contextSetting.modelKey, '1402');
  assert.equal(f.snapshot().contextSetting.customLimit, null);
  const request = {cascadeId:'A', cascadeConfig:{plannerConfig:{planModel:1402}}};
  await f.client.sendUserCascadeMessage(request);
  assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
});


test('known defaults travel with both message paths while explicit request budgets keep priority', async t => {
  const f = fixture(state('A', 0)); t.after(() => f.controller.dispose());
  f.mount(); await settle();
  await f.setLimit(512000); await f.setLimit(null);
  const plain = {cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model}}};
  const explicit = {cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model},checkpointConfig:{maxTokenLimit:320000,enabled:true,tokenThreshold:40000}}};
  for (const method of ['sendUserCascadeMessage','sendAllQueuedMessages']) {
    await f.client[method](plain);
    assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
    await f.client[method](explicit);
    assert.equal(f.calls.sent.at(-1).request, explicit);
    assert.equal(explicit.cascadeConfig.checkpointConfig.tokenThreshold, 40000);
  }
  assert.equal(plain.cascadeConfig.checkpointConfig, undefined, 'materializing a budget never mutates the caller request');
});

test('native notification failure preserves saved main limits and broadcasts refresh every window', async t => {
  const listeners = new Set(), notifications = [];
  let fail = true;
  const bridge = {
    getStatus:async () => ({nativeReady:false,mainMessage:'已保存，等待后端接入'}),
    subscribe(listener) {listeners.add(listener); return () => listeners.delete(listener);},
    async mainSettingsChanged(...args) {
      notifications.push(args);
      if (fail === 'read') {
        for (const listener of listeners) listener({nativeReady:true,mainMessage:'无法读取主代理上下文设置'});
        throw new Error('official storage unreadable');
      }
      if (fail) throw new Error('connection lost');
      return {nativeReady:true,mainMessage:'后端已接入'};
    }
  };
  const f = fixture(state('A',0), {windowGlobals:{__antigravitySubagentContext:bridge}});
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(await f.setLimit(512000), true, 'a committed setting stays successful when notification fails');
  assert.equal(f.storage['antigravityChineseHelper.contextLimit.1417'], '512000');
  assert.equal(f.snapshot().contextSetting.customLimit, 512000);
  assert.equal(f.snapshot().contextSetting.error, null);
  assert.match(f.snapshot().contextSetting.message, /设置已保存，后端同步失败/);
  assert.deepEqual(notifications, [[]], 'the notification carries no budget and the local change only notifies once');
  await f.client.sendUserCascadeMessage({cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model}}});
  assert.equal(f.calls.sent.at(-1).request.cascadeConfig.checkpointConfig.maxTokenLimit, 512000);
  fail = false;
  await f.nativeStorage.updateItems({'antigravityChineseHelper.contextLimit.1417':'600000'}); await settle();
  assert.equal(notifications.length, 2);
  assert.equal(f.snapshot().contextSetting.customLimit, 600000);
  assert.equal(f.snapshot().contextSetting.nativeReady, true);
  assert.equal(f.snapshot().contextSetting.message, '后端已接入');
  for (const listener of listeners) listener({nativeReady:false,mainMessage:'后端已断开'});
  assert.equal(f.snapshot().contextSetting.nativeReady, false);
  assert.equal(f.snapshot().contextSetting.message, '后端已断开');
  fail = 'read';
  assert.equal(await f.setLimit(null), true, 'a notification failure after its broadcast must preserve a committed reset');
  assert.equal(f.snapshot().contextSetting.customLimit, null);
  assert.equal(f.storage['antigravityChineseHelper.contextLimit.1417'], undefined);
  assert.equal(f.snapshot().contextSetting.error, null);
  assert.match(f.snapshot().contextSetting.message, /设置已保存，后端同步失败.*official storage unreadable/);
  for (const listener of listeners) listener({nativeReady:true,mainMessage:'',error:'子代理额度保存失败'});
  assert.equal(f.snapshot().contextSetting.message, '', 'an unrelated child setting error does not make main synchronization fail');
  for (const listener of listeners) listener({nativeReady:true,mainMessage:'无法读取主代理上下文设置'});
  assert.equal(f.snapshot().contextSetting.message, '无法读取主代理上下文设置', 'main status remains visible after restoring the default');
  f.controller.dispose();
  assert.equal(listeners.size, 0);
});


test('disabled context overrides ignore saved budgets and preserve native sends and usage', async t => {
  let storageReads = 0, bridgeReads = 0;
  const f = fixture(state('A', 1), {contextOverridesEnabled:false,
    stored:{'antigravityChineseHelper.contextLimit.1417':'768000'},
    load:() => { storageReads++; return {'antigravityChineseHelper.contextLimit.1417':'768000'}; },
    windowGlobals:{__antigravitySubagentContext:{
      getStatus() { bridgeReads++; }, subscribe() { bridgeReads++; }
    }},
    metadata:() => ({generatorMetadata:[record(0, {usage:usage(100, 20, 30)})]}),
    config:() => ({cascadeConfig:{checkpointConfig:{enabled:true,maxTokenLimit:512000},plannerConfig:{maxOutputTokens:65536}}})
  });
  t.after(() => f.controller.dispose());
  const originalMessage = f.client.sendUserCascadeMessage, originalQueued = f.client.sendAllQueuedMessages;
  f.mount(); await settle();
  assert.equal(f.client.sendUserCascadeMessage, originalMessage);
  assert.equal(f.client.sendAllQueuedMessages, originalQueued);
  assert.equal(storageReads, 0);
  assert.equal(bridgeReads, 0);
  assert.equal(f.snapshot().contextSetting, null);
  assert.equal(f.snapshot().compactionReference, 512000);
  assert.equal(f.snapshot().metrics.outputTokens, 20);
  assert.equal(await f.setLimit(900000), false);
  assert.equal(f.calls.saved.length, 0);
  for (const method of ['sendUserCascadeMessage','sendAllQueuedMessages']) {
    const request = {cascadeId:'A',cascadeConfig:{plannerConfig:{planModel:model}}};
    await f.client[method](request);
    assert.equal(f.calls.sent.at(-1).request, request);
    assert.equal(request.cascadeConfig.checkpointConfig, undefined);
  }
});

test('compact action guards empty conversations, busy runs, and unsent drafts before submitting /compact', async t => {
  const send = deferred();
  const submitted = [];
  const compactInfo = {$typeName:'exa.codeium_common_pb.SlashCommandInfo', name:'compact', type:1};
  const composer = {
    footer:{isConvoInputEmpty:true, hasAttachments:false, canSendWithoutText:false, isRunning:false,
      isConvoLoading:false, inExistingConversation:false, audioPhase:'idle', slashCommandItems:[{info:compactInfo}]},
    slashItems:[{info:compactInfo}],
    submit:(items, media, clearEditor) => { submitted.push({items, media, clearEditor}); return send.promise; }
  };
  const f = fixture({conversationId:'_new', fullyIdle:true, trajectorySlice:null}, {
    contextOverridesEnabled:false, composer, metadata:() => ({generatorMetadata:[record(0)]})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().compact.enabled, false);
  assert.match(f.snapshot().compact.reason, /尚无对话记录/);
  assert.equal(await f.compact(), false);
  assert.equal(submitted.length, 0);

  composer.footer = {...composer.footer, inExistingConversation:true, isRunning:true};
  f.emit(state('A', 1)); await settle();
  assert.equal(f.snapshot().compact.enabled, false);
  assert.match(f.snapshot().compact.reason, /正在运行中/);

  composer.footer = {...composer.footer, isRunning:false, isConvoInputEmpty:false};
  f.emit({...state('A', 1), fullyIdle:true}); await settle();
  assert.equal(f.snapshot().compact.enabled, false);
  assert.match(f.snapshot().compact.reason, /未发送内容/);
  assert.equal(await f.compact(), false, 'must never submit /compact over an unsent user draft');
  assert.equal(submitted.length, 0);

  composer.footer = {...composer.footer, isConvoInputEmpty:true};
  f.mutateComposer(); await settle();
  assert.equal(f.snapshot().compact.enabled, true);

  const pendingCompact = f.compact();
  assert.equal(f.snapshot().compact.busy, true);
  assert.equal(f.snapshot().compact.enabled, false);
  assert.equal(submitted.length, 1);
  assert.deepEqual(Array.from(submitted[0].media), []);
  assert.equal(submitted[0].items.length, 1);
  assert.equal(submitted[0].items[0].$typeName, 'exa.codeium_common_pb.TextOrScopeItem');
  assert.deepEqual(JSON.parse(JSON.stringify(submitted[0].items[0].chunk)), {
    case:'item',
    value:{
      $typeName:'exa.codeium_common_pb.ContextScopeItem',
      scopeItem:{case:'slashCommand', value:{
        $typeName:'exa.codeium_common_pb.SlashCommandScopeItem',
        info:compactInfo,
        argumentValues:{}
      }}
    }
  });

  f.emit({...state('A', 1), fullyIdle:false, activeHook:{hookName:'context_summary'}});
  send.resolve();
  assert.equal(await pendingCompact, true);
  await settle();
  assert.equal(f.snapshot().compact.busy, true, 'native context_summary hook keeps compact button in busy state');

  f.emit({...state('A', 1), fullyIdle:true, activeHook:null}); await settle();
  assert.equal(f.snapshot().compact.busy, false);
  assert.equal(f.snapshot().compact.enabled, true);
});

test('quotaValues resolves Orchestrator planner quotas via trigger text and history fallback while isolating custom models', async t => {
  const quotaGroups = [
    {buckets:[
      {bucketId:'gemini-5h', window:'5h', remaining:{case:'remainingFraction', value:0.8}, resetTime:{seconds:1800000000}},
      {bucketId:'gemini-weekly', window:'weekly', remaining:{case:'remainingFraction', value:0.6}, resetTime:{seconds:1800100000}},
      {bucketId:'3p-5h', window:'5h', remaining:{case:'remainingFraction', value:0.4}, resetTime:{seconds:1800000000}},
      {bucketId:'3p-weekly', window:'weekly', remaining:{case:'remainingFraction', value:0.2}, resetTime:{seconds:1800100000}}
    ]}
  ];
  const f = fixture(state('A', 0), {
    contextOverridesEnabled:false,
    selected:{label:'Orchestrator', isCustom:false},
    anchorText:'Orchestrator Gemini 4 Neon 高',
    quotaGroups,
    metadata:() => ({generatorMetadata:[record(0, {modelDisplayName:'Gemini 4 Neon'})]})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().fiveHourQuota.remainingFraction, 0.8);
  assert.equal(f.snapshot().weeklyQuota.remainingFraction, 0.6);

  f.setAnchorText('编排器 Claude Sonnet 5.5 高');
  await settle();
  assert.equal(f.snapshot().fiveHourQuota.remainingFraction, 0.4);
  assert.equal(f.snapshot().weeklyQuota.remainingFraction, 0.2);

  f.setAnchorText("Orchestrator The Orchestrator's own planner");
  f.emit(state('A', 1)); await settle();
  assert.equal(f.snapshot().fiveHourQuota.remainingFraction, 0.8);
  assert.equal(f.snapshot().weeklyQuota.remainingFraction, 0.6);

  f.select(9999, 'MyLocalLlama', {isCustom:true});
  f.setAnchorText('MyLocalLlama');
  await settle();
  assert.equal(f.snapshot().fiveHourQuota, null);
  assert.equal(f.snapshot().weeklyQuota, null);
});

test('compaction state tracks historical and new checkpoints from chatStartMetadata, handles CLEARED steps, and surfaces completion receipt', async t => {
  const stepPayloads = {
    296: {
      type:23, status:5,
      metadata:{createdAt:{seconds:1795700000, nanos:0}, modelUsage:usage(120, 45, 800)},
      step:{case:'dummy', value:{}}
    },
    637: {
      metadata:{createdAt:{seconds:1795705000, nanos:0}, modelUsage:usage(150, 60, 900)},
      step:{case:'checkpoint', value:{
        checkpointIndex:1, includedStepIndexStart:296, includedStepIndexEnd:637,
        sessionSummary:'Summary at step 637', userIntent:'Keep writing'
      }}
    },
    1080: {
      metadata:{createdAt:{seconds:1795709000, nanos:0}, modelUsage:usage(180, 70, 950)},
      step:{case:'checkpoint', value:{
        checkpointIndex:2, includedStepIndexStart:637, includedStepIndexEnd:1079,
        sessionSummary:'Auto summary at step 1080', usedFallbackSummary:true
      }}
    }
  };
  const metaA = [
    record(0, {chatStartMetadata:{startStepIndex:0, checkpointIndex:-1}}),
    record(1, {chatStartMetadata:{startStepIndex:296, checkpointIndex:0}}),
    record(2, {chatStartMetadata:{startStepIndex:637, checkpointIndex:1}}),
  ];
  const f = fixture({
    ...state('A', 3),
    compactedAtStepIndices:[297, 638]
  }, {
    contextOverridesEnabled:false,
    composer:{footer:{isConvoInputEmpty:true, isRunning:false, isConvoLoading:false, inExistingConversation:true, audioPhase:'idle'}, submit:async () => {}},
    metadata:request => request.cascadeId === 'A' ? {generatorMetadata:metaA.slice(request.generatorMetadataOffset)} : {generatorMetadata:[]},
    steps:request => ({steps:stepPayloads[request.stepOffset] ? [stepPayloads[request.stepOffset]] : []})
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.calls.steps.length, 0, 'existing checkpoints do not eagerly call getCascadeTrajectorySteps');
  assert.equal(f.snapshot().compact.justCompacted, false, 'hydrating historical checkpoints never flashes completion receipt');
  assert.deepEqual(f.snapshot().compactions.steps, [296, 637], 'post-compaction response steps from compactedAtStepIndices never pollute checkpoint steps');
  assert.equal(f.snapshot().compactions.selectedStep, 637);
  assert.equal(f.snapshot().compactions.entry.status, 'idle');

  const cleared = await f.selectCompaction(296);
  assert.equal(cleared.status, 'ready');
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.checkpointIndex, 0, 'falls back to 0-based checkpointIndex from chatStartMetadata');
  assert.deepEqual(structuredClone(cleared.usage), {input:120, output:45, cache:800});
  assert.deepEqual(structuredClone(f.calls.steps), [{cascadeId:'A', stepOffset:296, trajectoryVerbosity:3}]);

  const second = await f.selectCompaction(637);
  assert.equal(second.status, 'ready');
  assert.equal(second.cleared, false);
  assert.equal(second.sessionSummary, 'Summary at step 637');
  assert.equal(second.includedStart, 296);
  assert.equal(second.includedEnd, 637);

  await f.selectCompaction(637);
  assert.equal(f.calls.steps.length, 2, 'ready summary is cached per (cascadeId, stepIndex)');

  f.emit({
    ...state('A', 3, {
      contextWindowUsage:{generatorMetadataIndex:2, lastStepIndex:1080, estimatedTokensUsed:32000, maxContextTokens:512000, estimatedAfterCompaction:true}
    }),
    compactedAtStepIndices:[297, 638, 1084],
    fullyIdle:true
  }); await settle();
  assert.equal(f.snapshot().compact.justCompacted, true, 'newly added compaction triggers completion receipt');
  assert.deepEqual(f.snapshot().compactions.steps, [296, 637, 1080]);
  assert.equal(f.snapshot().compactions.selectedStep, 1080);
  assert.equal(f.snapshot().compactions.entry.status, 'idle');

  f.emit(state('B', 1)); await settle();
  assert.equal(f.snapshot().compact.justCompacted, false);
  assert.deepEqual(f.snapshot().compactions.steps, []);
});

test('post-compaction contextWindowUsage updates context usage immediately, on re-entry, and yields to the next turn', async t => {
  const preCompactionUsage = usage(120000, 3000, 250000);
  const metaDeferred = deferred();
  const metaA = [record(0), {...record(1, {usage:preCompactionUsage, chatStartMetadata:{contextWindowMetadata:{maxContextTokens:512000}}})}];
  const f = fixture({
    ...state('A', 2, {
      contextWindowUsage:{generatorMetadataIndex:1, lastStepIndex:10, estimatedTokensUsed:45000, maxContextTokens:512000, estimatedAfterCompaction:true}
    }),
    fullyIdle:true
  }, {
    contextOverridesEnabled:false,
    metadata:request => request.cascadeId === 'A' ? {generatorMetadata:metaA.slice(request.generatorMetadataOffset)}
      : metaDeferred.promise
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.equal(f.snapshot().used, 45000, 're-entry into compacted conversation shows post-compaction estimate over stale generator record');
  assert.equal(f.snapshot().maxContext, 512000);
  assert.equal(f.snapshot().compactionReference, 512000);
  assert.equal(f.snapshot().estimatedTokens, 45000);
  assert.equal(f.snapshot().snapshotLabel, '压缩后预估');

  // Advancing to generation 3 while start snapshot has no usage keeps compactedUsage (zero flicker)
  const nextStart = state('A', 3, {
    contextWindowUsage:{generatorMetadataIndex:1, lastStepIndex:10, estimatedTokensUsed:45000, maxContextTokens:512000, estimatedAfterCompaction:true}
  });
  f.emit(nextStart); await settle();
  assert.equal(f.snapshot().used, 45000);

  // Once the new generation reports real tokens and estimatedAfterCompaction clears, live usage takes over
  metaA.push(record(2, {usage:usage(10000, 500, 38000), chatStartMetadata:{contextWindowMetadata:{maxContextTokens:512000}}}));
  f.emit({
    ...state('A', 3, {
      stepUsage:usage(10000, 500, 38000),
      contextWindowUsage:{generatorMetadataIndex:2, lastStepIndex:12, estimatedTokensUsed:48500, maxContextTokens:512000, estimatedAfterCompaction:false}
    }),
    fullyIdle:true
  }); await settle();
  assert.equal(f.snapshot().used, 48500);
  assert.match(f.snapshot().snapshotLabel, /模型统计/);

  // Zero-token post-compaction estimate is preserved rather than discarded as falsy
  f.emit({
    ...state('B', 1, {
      contextWindowUsage:{generatorMetadataIndex:0, lastStepIndex:1, estimatedTokensUsed:0, maxContextTokens:512000, estimatedAfterCompaction:true}
    }),
    fullyIdle:true
  }); await settle();
  assert.equal(f.snapshot().used, 0);
  assert.equal(f.snapshot().maxContext, 512000);
  assert.equal(f.snapshot().snapshotLabel, '压缩后预估');
  metaDeferred.resolve({generatorMetadata:[record(0, {usage:usage(50000, 1000, 50000), chatStartMetadata:{contextWindowMetadata:{maxContextTokens:512000}}})]});
  await settle();
  assert.equal(f.snapshot().used, 0, 'resolving pre-compaction metadata must not overwrite estimatedAfterCompaction');
});
