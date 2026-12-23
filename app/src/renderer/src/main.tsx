import * as Tip from '@radix-ui/react-tooltip';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './brand/tokens.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Tip.Provider delayDuration={350}>
      <App />
    </Tip.Provider>
  </StrictMode>,
);
