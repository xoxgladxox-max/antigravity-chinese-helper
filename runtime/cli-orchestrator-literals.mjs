import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';

const model = 'google3/third_party/jetski/cli/model/model.';
const effort = model + 'renderOrchestratorEffort';
const render = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';
const keyHint = 'google3/third_party/jetski/cli/layout/layout.KeyHint';

export const orchestratorEffortLiteralProfiles = [
  {name:effort, literals:[[0,8,2,3,'Effort']], verifiedCalls:[[0x58, render]]},
  {name:effort, literals:[[0,8,3,4,'Effort']], verifiedCalls:[[0x58, render]]},
  {name:model + 'orchestratorState.hints', layouts:[
    {literals:[[0,-4,5,6,'Effort'],[0x90,0x8c,4,5,'Effort']], verifiedCalls:[[0x68,keyHint],[0xec,keyHint]]},
    {literals:[[0,-4,4,5,'Effort'],[0x164,0x160,4,5,'Effort']], verifiedCalls:[[0x7c,keyHint],[0x1d4,keyHint]]},
    // 1.5.17 selects the current field name before constructing one left/right hint.
    {literals:[[0,-4,4,5,'Mode'],[0x1c,0x18,4,5,'Effort']], verifiedCalls:[[0x98,keyHint]]},
  ], resolve:relocateStatusLiteralLayouts},
].map(profile => ({...profile, optional:true, resolve:profile.resolve ?? relocateStatusLiteralGroup}));

// The role's selected effort also controls its color and is persisted as an
// English key. Translate the copy passed to the three display paths only.
export function collectOrchestratorEffortSites(buffer, metadata) {
  const fn = metadata.functions.get(effort);
  if (!fn) return [];
  const layouts = [
    // Compact: the middle argument of "[" + label + "]".
    {literals:[[0x198,0x1a0,1,2,'[']], guards:[[0x1bc,0xaa0203e6]],
      verifiedCalls:[[0x180,model + 'renderSlideChevron'],[0x1c0,'runtime.concatstring3'],[0x210,model + 'renderEffortText']],
      pointerRegister:3, lengthRegister:4},
    // The focused label was passed directly to renderEffortText until 1.5.17,
    // which brackets its display copy. Both layouts keep the original style key.
    {layouts:[
      {literals:[], guards:[[0x6c8,0xb24003e4],[0x6c0,0xaa0003e2],[0x6c4,0xaa0103e3]],
        verifiedCalls:[[0x6d4,model + 'renderEffortText']], pointerRegister:2, lengthRegister:3},
      {literals:[[0x68c,0x694,1,2,'[']], guards:[[0x6b0,0xaa0203e6]],
        verifiedCalls:[[0x674,'runtime.concatstring2'],[0x6b4,'runtime.concatstring3'],[0x704,model + 'renderEffortText']],
        pointerRegister:3, lengthRegister:4},
    ]},
    // Unfocused: the row builds a one-element []string for Style.Render.
    {literals:[], guards:[[0x900,0xa9001363],[0x93c,0xb24003e1],[0x940,0xaa0103e2]],
      verifiedCalls:[[0x8d4,'runtime.concatstring2'],[0x944,render]], pointerRegister:3, lengthRegister:4},
  ];
  return layouts.map(layout => {
    const resolve = layout.layouts ? relocateStatusLiteralLayouts : relocateStatusLiteralGroup;
    const profile = resolve(buffer, metadata, {name:effort, ...layout});
    const [offset,word] = profile.guards[0], fileOffset = fn.fileOffset + offset;
    return {functionName:effort, rva:fn.rva + offset, fileOffset, word,
      pointerRegister:profile.pointerRegister, lengthRegister:profile.lengthRegister};
  });
}
