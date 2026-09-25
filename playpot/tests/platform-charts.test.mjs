import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Columns, Sparkbars } from '../src/components/platform/charts.tsx';

const columns = count => Array.from({ length: count }, (_, i) => ({ label: `Epoch ${i + 1}`, value: i === 0 ? 18 : 0, display: i === 0 ? '18.00 U' : '0.00 U', partial: i === count - 1 }));
const numbers = (markup, attribute) => [...markup.matchAll(new RegExp(`${attribute}="(-?[0-9.]+)"`, 'g'))].map(match => Number(match[1]));

test('CH01 with many epochs the columns keep a positive width and every label stays inside the chart', () => {
  for (const count of [1, 4, 12, 30]) {
    const svg = renderToStaticMarkup(createElement(Columns, { columns: columns(count), ariaLabel: 'Contributions per epoch' }));
    for (const x of numbers(svg, 'x')) assert.ok(x >= 0 && x <= 560, `${count} columns: a label at x=${x}`);
    const bars = [...svg.matchAll(/d="M([0-9.]+),160 V[0-9.]+ Q[0-9.]+,[0-9.]+ [0-9.]+,[0-9.]+ H[0-9.]+ Q([0-9.]+),/g)].map(match => Number(match[2]) - Number(match[1]));
    assert.equal(bars.length, count);
    for (const width of bars) assert.ok(width > 0, `${count} columns: a bar ${width} wide`);
  }
});

test('CH02 a crowded axis names epochs by number once, and the open period is not labelled on top of the largest column', () => {
  const svg = renderToStaticMarkup(createElement(Columns, { columns: columns(12), ariaLabel: 'x' }));
  assert.match(svg, />Epoch</, 'one axis title');
  assert.doesNotMatch(svg, />Epoch 2</, 'labels are the numbers');
  assert.match(svg, />12</);
  const wide = renderToStaticMarkup(createElement(Columns, { columns: columns(4), ariaLabel: 'x' }));
  assert.match(wide, />Epoch 4 · open</, 'with room the labels are written in full');
  const adjacent = renderToStaticMarkup(createElement(Columns, { columns: [{ label: 'Epoch 1', value: 5, display: '5.00 U' }, { label: 'Epoch 2', value: 9, display: '9.00 U', partial: true }], ariaLabel: 'x' }));
  assert.equal([...adjacent.matchAll(/class="label/g)].length, 1, 'the open column is the largest: one label, not two');
});

test('CH03 the sparkline never draws a bar of zero or negative width', () => {
  for (const count of [1, 12, 26, 40]) {
    const svg = renderToStaticMarkup(createElement(Sparkbars, { values: Array.from({ length: count }, (_, i) => i), ariaLabel: 'x' }));
    const widths = [...svg.matchAll(/<rect[^>]*width="(-?[0-9.]+)"/g)].map(match => Number(match[1]));
    assert.equal(widths.length, count);
    for (const width of widths) assert.ok(width > 0, `${count} bars: ${width}`);
  }
});
