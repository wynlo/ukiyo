import * as Tip from '@radix-ui/react-tooltip';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../brand/tokens.css';
import { Panel } from './Panel';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Tip.Provider delayDuration={350}>
      <Panel />
    </Tip.Provider>
  </StrictMode>,
);
