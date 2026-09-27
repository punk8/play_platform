/** The five stages of the Playpot cycle. x and y place each node on the 900×500 kingdom map. */
export const stages = [
  { title: 'Real revenue', short: 'Revenue', tab: 'Revenue', note: 'It begins with something useful.', body: 'Apps in the ecosystem generate real revenue through real activity. An agreed contribution begins the cycle.', label: 'Activity becomes contribution', x: 132, y: 232 },
  { title: 'External assets', short: 'Assets', tab: 'Assets', note: 'Give the kingdom a foundation.', body: 'After applicable costs, obligations and buffers, contributions can be converted into tokenized stocks, ETH and approved fundamental crypto assets under the reserve policy.', label: 'Revenue becomes external reserves', x: 304, y: 104 },
  { title: 'Protocols-Owned Liquidity', short: 'Shared reserve', tab: 'Reserve', note: 'Many apps. One shared foundation.', body: 'The ecosystem builds a shared, protocol-owned external reserve. This is capital held for the ecosystem, rather than a POT/ETH trading pool.', label: 'A shared reserve across protocols', x: 592, y: 104 },
  { title: 'Real + Fair Proof of Liquidity', short: 'Proof of contribution', tab: 'Rewards', note: 'Recognize what people contribute.', body: 'Verified contribution can qualify for bounded POT incentives from a reserved, pre-minted allocation. Rules and available inventory limit every release.', label: 'Verified contribution → bounded incentives', x: 765, y: 232 },
  { title: 'More productive activity', short: 'Activity', tab: 'Activity', note: 'The next chapter starts with the apps.', body: 'Participation and useful applications bring activity back into the ecosystem. New real revenue can begin the cycle again.', label: 'Participation returns to the ecosystem', x: 448, y: 407 },
] as const;

export type Stage = (typeof stages)[number];

export const stageNumber = (index: number) => String(index + 1).padStart(2, '0');
