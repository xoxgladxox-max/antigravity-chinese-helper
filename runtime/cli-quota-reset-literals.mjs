import { relocateStatusLiteralGroup } from './cli-panel-status-profiles.mjs';

const model = 'google3/third_party/jetski/cli/model/model.';
const usage = model + '(*UsageModel).';
const banked = usage + 'renderBankedResetsBlock';
const card = model + '(*quotaResetCard).render';
const quotaNoun = 'cli-quota-reset:';
const concat = 'runtime.concatstring3';
const boxString = 'runtime.convTstring';

function display(name, literals, verifiedCalls = [], guards = []) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup, literals, verifiedCalls, guards};
}

// The native count comparison chooses the pointer and length together before
// boxing the noun. Keep both choices and all subsequent format arguments.
const resetNoun = (pointer, length, pr, lr, text) => [pointer, length, pr, lr, text, undefined, quotaNoun];

export const cliQuotaResetLiteralProfiles = [
  display(usage + 'handleBankedResetClaimResult', [[0x134,0x13c,0,1,'%s refilled to 100%% (%s)',0x14c]]),
  display(usage + 'usageHints', [[0x180,0x188,3,4,'Confirm reset'], [0x1a0,0x1a8,3,4,'Cancel']]),
  ...[[banked,12],[card,16]].map(([owner,consumer]) =>
    display(owner, [[0,8,1,2,'! Could not claim reset: ']], [[consumer,'runtime.concatstring2']])),

  {...display(banked, [
    resetNoun(0x7cc,0x7c0,2,1,'reset'), resetNoun(0x7d4,0x7c4,3,2,'resets'),
  ], [[0x7e0,boxString]], [[0x7c8,0x9a820021], [0x7dc,0x9a830040]]), occurrences:2},
  display(banked, [[0x7f8,0x800,0,1,'%d %s available',0x814]]),
  display(banked, [[0xb20,0xb28,4,5,'Refills this group; weekly schedule unchanged']]),
  display(banked, [[0xc04,0xbe8,1,2,'Covers: ']], [[0xc0c,concat]]),
  display(banked, [
    [0xe40,0xe48,1,2,'Confirm reset? Refills '],
    [0xe54,0xe5c,5,6,' to 100%'],
  ], [[0xe60,concat]]),
  {name:banked, optional:true, formats:['Uses 1 of %d banked %s (%s). Weekly schedule unchanged.','[r] Reset %s now']},
  display(banked, [[0x11c4,0x11cc,1,2,'[y] Reset now'], [0x1250,0x1258,1,2,'[n] Cancel']]),

  display(card, [[0x7b8,0x7c0,0,1,'Refills %s to 100%%',0x7d0]]),
  display(card, [
    resetNoun(0x9a8,0x99c,0,0,'reset'), resetNoun(0x9b0,0x9a0,2,1,'resets'),
  ], [[0x9bc,boxString]], [[0x9a4,0x9a810001], [0x9b8,0x9a820000]]),
  display(card, [[0x9ec,0x9f4,0,1,'Uses 1 of %d banked %s (%s) · weekly schedule unchanged',0xa04]]),
  display(card, [
    resetNoun(0xf30,0xf24,4,4,'reset'), resetNoun(0xf38,0xf28,5,5,'resets'),
  ], [[0xf44,boxString]], [[0xf2c,0x9a850081], [0xf40,0x9a850080]]),
  display(card, [[0xf74,0xf7c,0,1,'%s reached · %d banked %s available (%s)',0xf8c]]),
  display(card, [[0x10dc,0x10e4,0,1,'Refills %s to 100%% (weekly schedule unchanged)',0x10f4]]),
  display(card, [
    [0x1364,0x136c,0,1,'1. Use banked reset & retry  (uses 1 of %d)',0x137c],
    [0x1388,0x1390,3,4,'2. Switch model (/model)'], [0x139c,0x13a4,3,4,'3. Dismiss'],
  ]),
];
