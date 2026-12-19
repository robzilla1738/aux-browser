import assert from 'node:assert/strict';
import test from 'node:test';
import {widgetBackground, widgetDefaults, widgetPalette, widgetStyle} from './appearance.ts';
import {calendarMonth} from './calendar.ts';
import {parseWidgetSpec, type WidgetSpec} from '../../../shared/widgets.ts';

const clock: WidgetSpec = {kind: 'clock', title: 'Time', source: {kind:'clock'}, size:'medium', pins:{home:true,mini:true}, intervalMinutes:0};

test('widget palettes are selected per layout and keep background paint independent of content opacity', () => {
  assert.notEqual(widgetPalette(clock).background, widgetPalette({...clock, kind:'metric'}).background);
  assert.equal(widgetDefaults({...clock, kind:'custom'}).fill, 'default');
  assert.equal(widgetBackground(clock), 'var(--aux-surface-1)');
  const style = widgetStyle(clock, false) as Record<string, unknown>;
  assert.equal(style['--aux-widget-ink'], 'var(--aux-text)');
  assert.match(widgetBackground({...clock, appearance: {preset: 'orchid'}}), /radial-gradient/);
  assert.match(widgetBackground({...clock, appearance: {fill: 'glow', background: '#123456'}}), /#123456/);
  const edited = parseWidgetSpec({...clock, appearance: {preset:'ink', fill:'gradient', background:'#123456', secondary:'#654321',
    foreground:'#ffffff', opacity:0, angle:0, padding:0, radius:0, borderWidth:0, align:'end'}});
  assert.equal(widgetBackground(edited), 'linear-gradient(0deg, #123456 6%, #654321)');
  for (const mini of [false,true]) {
    const style = widgetStyle(edited,mini) as Record<string,unknown>;
    assert.equal(style['--aux-widget-opacity'], 0);
    assert.equal(style['--aux-widget-ink'], '#ffffff');
    assert.equal(style['--aux-widget-align'], 'end');
    for (const key of ['--aux-widget-radius','--aux-widget-padding','--aux-widget-border']) assert.equal(style[key], '0px');
  }
});

test('calendar respects local week starts, leap days and the selected time zone at midnight', () => {
  const date = new Date('2024-03-01T01:30:00Z');
  const west = calendarMonth(date,'America/Los_Angeles','en-US');
  assert.deepEqual([west.day,west.days,west.offset,west.weekdays[0]], [29,29,4,'S']);
  const east = calendarMonth(date,'Asia/Tokyo','en-GB');
  assert.deepEqual([east.day,east.days,east.offset,east.weekdays[0]], [1,31,4,'M']);
  assert.throws(() => calendarMonth(date,'Invalid/Zone'), RangeError);
});
