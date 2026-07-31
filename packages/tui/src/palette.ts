import { createContext, useContext } from 'react';
import { PALETTES, type Palette } from './theme.js';

/**
 * The active palette, in context rather than threaded through every prop.
 *
 * Nothing below chooses a colour by name — components ask for a role
 * (`attention`, `danger`) and the theme decides what that is on this
 * background. That is what keeps the dark/light split from becoming two
 * copies of the same components.
 */
export const PaletteContext = createContext<Palette>(PALETTES.dark);

export function usePalette(): Palette {
  return useContext(PaletteContext);
}
