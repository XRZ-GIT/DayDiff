import { registerPlugin } from '@capacitor/core';

type SaveOptions = { filename: string; data: string; mime: string; binary: boolean; downloads: boolean };
export type SaveResult = { location?: string; cancelled?: boolean };
export const android = registerPlugin<{
  theme(options: { dark: boolean }): Promise<void>;
  save(options: SaveOptions): Promise<SaveResult>;
}>('DayDiff');
