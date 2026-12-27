import type { MapDisplay } from './atlas';
import type { Marker } from './markers';

export interface DrawFrame {
  display: MapDisplay;
  markers: Marker[];
  selected: string;
  playing: boolean;
  controls: number;
  labels: boolean;
  reducedMotion: boolean;
  time: number;
}
