import type { ReactNode } from "react";
import {
  ArrowUpRight, AudioLines, CarFront, ChevronDown, CodeXml,
  Earth, FileText, Flag, Monitor, type LucideIcon,
} from "lucide-react";
import styles from "./Credits.module.css";

function Source({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
}

function Group({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
  return (
    <details className={styles.group}>
      <summary>
        <Icon size={17} aria-hidden />
        {title}
        <ChevronDown className={styles.chevron} size={16} aria-hidden />
      </summary>
      <div className={styles.body}>{children}</div>
    </details>
  );
}

const by = "https://creativecommons.org/licenses/by/4.0/";
const cc0 = "https://creativecommons.org/publicdomain/zero/1.0/";

/** Static, local credits remain readable even when external sources are offline. */
export default function Credits() {
  return (
    <div className={styles.credits}>
      <p className={styles.about}>
        Stint is an independent race viewer by <Source href="https://github.com/joeblau/stint">Joe Blau</Source>,
        inspired by <Source href="https://www.lapz.io/">Lapz</Source>.
      </p>
      <div className={styles.groups}>
        <Group icon={Flag} title="Race data">
          <p>
            Historical timing, telemetry and positions come from <Source href="https://openf1.org/">OpenF1</Source>.
            Stint aligns recorded samples to circuit geometry and reconstructs motion between them.
            Demo races use simulated results.
          </p>
          <p>
            © OpenF1. OpenF1-derived data is shared under <Source href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</Source>.
            Team radio and other third-party media retain their own rights.
          </p>
          <p>
            The 2026 <Source href="https://www.formula1.com/en/racing/2026">calendar</Source> and{" "}
            <Source href="https://www.formula1.com/en/teams">grid</Source> reflect a season snapshot.
            Weekend dates use each venue’s local time.
          </p>
        </Group>
        <Group icon={Earth} title="Globe, maps and circuits">
          <p>
            Earth imagery by <Source href="https://www.solarsystemscope.com/textures/">Solar System Scope / INOVE</Source>,
            based on NASA Blue Marble. Stint combines day, night and cloud layers under{" "}
            <Source href={by}>CC BY 4.0</Source>.
          </p>
          <p>
            Map extracts © <Source href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</Source>{" "}
            and <Source href="https://docs.overturemaps.org/attribution/">Overture Maps Foundation</Source>{" "}
            under the <Source href="https://opendatacommons.org/licenses/odbl/1-0/">Open Database License</Source>.
            Overture 2026-11-18.0 includes CDLA-Permissive-2.0 and ODbL 1.0 layers.
            Sources include Microsoft ML Buildings, Google Open Buildings, TomTom and Esri Community Maps.
          </p>
          <p>
            Archive maps include <Source href="https://openfreemap.org/">OpenFreeMap</Source>, OpenStreetMap contributors
            (ODbL 1.0) and <Source href="https://openmaptiles.org/">OpenMapTiles</Source> (CC BY 4.0).
            Contains modified Copernicus Sentinel data 2025–2026 (ESA).
          </p>
          <p>
            Measurements use Esri World Imagery (Esri, Maxar, Earthstar Geographics, and the GIS User Community).
            Miami uses Miami-Dade County | GIS Groups MDCImagery_WebMercator, for public use, as-is,
            and FIA 2026 Miami GP document 5.
          </p>
          <p>
            Spa uses Service public de Wallonie (SPW) Orthophotos 2024 (CC BY 4.0) and Walloon MNT 2021–2022.
            Other sources include IGN France LiDAR HD and BD ORTHO THR (Licence Ouverte 2.0),
            USGS 3DEP and USDA NAIP (public domain), IGN España PNOA, ESA WorldCover 2021, basemap.at,
            PDOK / Beeldmateriaal Nederland and Regione Lombardia AGEA (CC BY 4.0), GSI Japan,
            and ESA Copernicus DEM GLO-30 and Sentinel-2 L2A. See full notices for each venue.
          </p>
          <p>
            Circuits adapt Tomislav Bacinger’s <Source href="https://github.com/bacinger/f1-circuits">f1-circuits</Source>{" "}
            (MIT) and <Source href="https://github.com/TUMFTM/racetrack-database">TUMFTM</Source> widths (LGPL-3.0 / GPL-3.0, full texts in section 08).
            Venue materials and trees include <Source href="https://polyhaven.com/license">Poly Haven</Source> assets (CC0).
          </p>
        </Group>
        <Group icon={CarFront} title="Cars and aircraft">
          <p>
            This work is based on "2026 Aston Martin AMR26" (https://sketchfab.com/3d-models/2026-aston-martin-amr26-be9fbc27a1fd4e97ad4302f5aa5125d5) by Dave Love SketchFab (https://sketchfab.com/Tyler_Dave) licensed under CC-BY-4.0 (http://creativecommons.org/licenses/by/4.0/).
          </p>
          <p>
            Stint adds custom liveries, overview, detail and cockpit models, wheels and suspension, with Meshopt and KTX2 compression.
          </p>
          <p>
            This work is based on "Gulfstream G650ER" (https://sketchfab.com/3d-models/gulfstream-g650er-b88fa0194c2b49ef8560337ab96d7579) by Luca Martina (https://sketchfab.com/LucaMartina) licensed under CC-BY-4.0 (http://creativecommons.org/licenses/by/4.0/)
          </p>
          <p>The jet mesh was simplified and repainted for globe flights.</p>
        </Group>
        <Group icon={AudioLines} title="Race audio">
          <p>
            Montreal.wav adapts “Formula F1 Racing.wav” by{" "}
            <Source href="https://freesound.org/people/monkeyman535/sounds/400130/">monkeyman535</Source>. Pursuit.wav adapts “live formula 1 racing 4” by{" "}
            <Source href="https://freesound.org/people/Geoff-Bremner-Audio/sounds/752118/">Geoff Bremner</Source> (Geoff-Bremner-Audio).
            Stint trims, filters and loops these recordings. The recordists do not endorse Stint. Both use <Source href={by}>CC BY 4.0</Source>.
          </p>
          <p>
            Monza.wav adapts “Monza track side.wav” by <Source href="https://freesound.org/people/wandererscapes/sounds/410894/">wandererscapes</Source>{" "}
            and Grandstand.wav adapts “R08-38-Cheering Crowd at Sporting Event.wav” by <Source href="https://freesound.org/people/craigsmith/sounds/486218/">craigsmith</Source>.
            Both recordings use <Source href={cc0}>CC0 1.0</Source>.
          </p>
          <p>
            StintGrid.mid plays with StintGrid.sf2, which uses{" "}
            <Source href="https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e">VSCO 2 Community Edition</Source>{" "}
            by Sam Gossner and Simon Dalzell (<Source href="https://versilian-studios.com/vsco-community/">CC0 1.0</Source>).
          </p>
        </Group>
        <Group icon={CodeXml} title="Software and type">
          <p>
            Built with <Source href="https://nextjs.org/">Next.js</Source>, <Source href="https://react.dev/">React</Source>,{" "}
            and <Source href="https://threejs.org/">Three.js WebGPU and TSL</Source> (MIT).
            Map archives use <Source href="https://github.com/protomaps/PMTiles">PMTiles</Source> by Protomaps LLC (BSD-3-Clause).
            <Source href="https://github.com/BinomialLLC/basis_universal">Basis Universal</Source> handles KTX2 textures (Apache-2.0).
            Mesh compression by <Source href="https://github.com/zeux/meshoptimizer">meshoptimizer</Source> (MIT).
            Data verification uses <Source href="https://github.com/paulmillr/noble-hashes">@noble/hashes</Source> (MIT).
          </p>
          <p>
            Icons by <Source href="https://lucide.dev/">Lucide</Source> (ISC) and{" "}
            <Source href="https://gitlab.com/catamphetamine/country-flag-icons">country-flag-icons</Source> (MIT).
            Inter, Barlow Condensed and IBM Plex Mono via{" "}
            <Source href="https://fontsource.org/">Fontsource</Source> under the SIL Open Font License.
          </p>
        </Group>
      </div>
      <div className={styles.resources}>
        <a href="/stint/credits/notices.txt" target="_blank" rel="noopener noreferrer">
          <FileText size={16} aria-hidden /> Full notices and licenses <ArrowUpRight size={15} aria-hidden />
        </a>
        <a href="/stint/mac" target="_blank" rel="noopener noreferrer">
          <Monitor size={16} aria-hidden /> Download Stint for Mac <ArrowUpRight size={15} aria-hidden />
        </a>
      </div>
      <p className={styles.disclaimer}>
        Stint has no affiliation with Lapz or the Formula 1 companies. F1, Formula 1,
        Grand Prix and related marks belong to Formula One Licensing B.V.
      </p>
    </div>
  );
}
