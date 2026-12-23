import { createContext, useContext } from 'react';

/**
 * False for a view that is open but not shown. The app keeps each opened view
 * mounted, so a view comes back with its data, its scroll position and its
 * Stage. A view that is not shown must not handle keys or draw frames.
 */
export const Active = createContext(true);
export const useActive = (): boolean => useContext(Active);
