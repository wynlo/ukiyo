import { Box, Text } from 'ink';
import type { StepState, TargetStatus } from '../meta.js';

function mark(state: StepState): { glyph: string; color: string } {
  switch (state) {
    case 'done':
      return { glyph: '●', color: 'green' };
    case 'partial':
      return { glyph: '◐', color: 'yellow' };
    case 'missing':
      return { glyph: '○', color: 'gray' };
  }
}

/** The reviews that are not of the assets and are not approved: "plan, 2 lights, 1 wind". */
function alsoOpen(row: TargetStatus): string {
  const open = (count: TargetStatus['lights'], what: string) => (count.total > count.approved ? [`${count.total - count.approved} ${what}`] : []);
  return [...(row.plan && row.plan !== 'approved' ? [row.plan === 'rejected' ? 'plan rejected' : 'plan'] : []), ...open(row.lights, 'lights'), ...open(row.effects, 'wind')].join(', ');
}

export function StatusTable({ rows, selected }: { rows: TargetStatus[]; selected?: number }) {
  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Box width={2} flexShrink={0} />
        <Box width={26} flexShrink={0}>
          <Text bold>target</Text>
        </Box>
        <Box width={4} flexShrink={0}>
          <Text bold>raw</Text>
        </Box>
        <Box width={4} flexShrink={0}>
          <Text bold>cut</Text>
        </Box>
        <Box width={6} flexShrink={0}>
          <Text bold>final</Text>
        </Box>
        <Box width={7} flexShrink={0}>
          <Text bold>packed</Text>
        </Box>
        <Box width={14} flexShrink={0}>
          <Text bold>review</Text>
        </Box>
      </Box>
      {rows.map((row, index) => {
        const raw = mark(row.raw);
        const cut = mark(row.cut);
        const fin = mark(row.final);
        const packed = mark(row.packed);
        const r = row.review;
        const open = alsoOpen(row);
        return (
          <Box key={row.target} flexDirection="column">
            <Box gap={1}>
              <Box width={2} flexShrink={0}>
                <Text color="cyan">{selected === index ? '›' : ' '}</Text>
              </Box>
              <Box width={26} flexShrink={0}>
                <Text inverse={selected === index}>{row.target}</Text>
              </Box>
              <Box width={4} flexShrink={0}>
                <Text color={raw.color}>{raw.glyph}</Text>
              </Box>
              <Box width={4} flexShrink={0}>
                <Text color={cut.color}>{cut.glyph}</Text>
              </Box>
              <Box width={6} flexShrink={0}>
                <Text color={fin.color}>{fin.glyph}</Text>
              </Box>
              <Box width={7} flexShrink={0}>
                <Text color={packed.color}>{packed.glyph}</Text>
              </Box>
              <Box width={14} flexShrink={0}>
                <Text>
                  <Text color="green">{r.approved}</Text>/<Text color="red">{r.rejected}</Text>/<Text color="yellow">{r.pending}</Text> of {r.total}
                </Text>
              </Box>
            </Box>
            {open || row.stale.length || row.warnings.length ? (
              <Box marginLeft={3} flexDirection="column">
                {open ? <Text color="yellow">also open: {open}</Text> : null}
                {row.stale.length ? <Text color="yellow">not packed since final: {row.stale.join(', ')}</Text> : null}
                {row.warnings.length ? <Text color="red">{row.warnings.join(' ')}</Text> : null}
              </Box>
            ) : null}
          </Box>
        );
      })}
      <Box marginTop={1}>
        <Text color="gray">review = approved/rejected/pending · ● done ◐ partial ○ missing</Text>
      </Box>
    </Box>
  );
}
