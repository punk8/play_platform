# Round cash split

Pure calculator for the four approved cash shares of one round, under rules revision
`playpot-v1.3-20260909`. Internal test module only.

Shares are 65% jackpot, 15% community reserve, 5% channel and 15% protocol, expressed as basis
points. Each of the first three is floored and the protocol share takes the entire rounding
remainder, so the four always sum to exactly the confirmed participation amount at any size.

Sponsorship and seed money are added to the jackpot whole. They are not part of the split base,
carry no share of their own, and create no tickets or PLAY.

The split base is confirmed user participation only: not gas, not sponsorship, not seed, not LP
principal, not fees. The caller establishes that.

This module computes shares. It moves no funds, decides no channel attribution, authorises no
community spend and offers no refund path; the rules revision provides no participation refund,
no round-cancellation refund and no refund reserve.
