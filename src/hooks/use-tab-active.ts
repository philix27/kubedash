import { createContext, useContext } from "react";

/**
 * Whether the dashboard tab this component lives in is the one on screen.
 * Tabs stay mounted in the background to keep their state; components use
 * this to pause work (polling, global shortcuts) while hidden.
 * Outside any tab it is always true.
 */
export const TabActiveContext = createContext(true);

export const useTabActive = () => useContext(TabActiveContext);
