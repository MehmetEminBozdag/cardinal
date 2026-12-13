import { describe, expect, it } from 'vitest';
import { COLUMN_WIDTH, layoutColumns, zoomAround } from '../SizeColumns';
import type { ColumnNode } from '../SizeColumns';

const node = (name: string, size: number, children: ColumnNode[] = []): ColumnNode => ({
  name,
  path: `/${name}`,
  kind: children.length ? 'dir' : 'file',
  size,
  logicalSize: size,
  fileCount: 1,
  unreadable: false,
  cloudOnly: false,
  grouped: 0,
  children,
});

describe('column view layout', () => {
  it('stacks children in the next column, as tall as their share', () => {
    const tree = node('root', 100, [node('a', 75, [node('a1', 25)]), node('b', 25)]);
    const boxes = layoutColumns(tree, 400);
    const byName = Object.fromEntries(boxes.map((box) => [box.node.name, box]));
    expect(byName.root).toMatchObject({ x: 0, y: 0, h: 400 });
    expect(byName.a).toMatchObject({ x: COLUMN_WIDTH, y: 0, h: 300 });
    expect(byName.b).toMatchObject({ x: COLUMN_WIDTH, y: 300, h: 100 });
    expect(byName.a1).toMatchObject({ x: COLUMN_WIDTH * 2, y: 0, h: 100 });
  });

  it('keeps the point under the cursor fixed while zooming', () => {
    // At zoom 1, scroll 0, content y 100 is under the cursor at 100.
    const scroll = zoomAround(0, 1, 4, 100);
    expect((scroll + 100) / 4).toBeCloseTo(100);
    // Zooming back out returns to the start.
    expect(zoomAround(scroll, 4, 1, 100)).toBeCloseTo(0);
  });
});
