import { registerPanel, setOpenPanel, closePanel } from "./panelManager.ts";

export type LayerId =
  | "labels"
  | "grid"
  | "constellations"
  | "nebulae"
  | "orbits"
  | "hz"
  | "skybox";

export interface LayerSpec {
  id: LayerId;
  isOn: () => boolean;
  toggle: () => void;
  // When provided and false, the layer is shown as disabled in the
  // panel and toggleLayer is a no-op. Drives state from external
  // conditions (e.g. camera distance for constellations).
  isAvailable?: () => boolean;
}

export interface LayersControl {
  toggleLayer: (id: LayerId) => void;
  // Re-syncs each button's active/disabled state with its predicates.
  // Cheap (one className + attribute toggle per layer); call from the
  // render loop so external state changes (camera position, etc.)
  // propagate to the panel.
  reflect: () => void;
}

export function setupLayersControl(layers: LayerSpec[], onChange: () => void): LayersControl {
  const container = document.getElementById("layers-control");
  const btn = document.getElementById("layers-btn");
  const elByLayer = new Map<LayerId, HTMLElement>();

  function reflect() {
    for (const l of layers) {
      const el = elByLayer.get(l.id);
      if (!el) continue;
      el.classList.toggle("active", l.isOn());
      const available = l.isAvailable ? l.isAvailable() : true;
      if (el instanceof HTMLButtonElement) el.disabled = !available;
    }
  }

  function toggleLayer(id: LayerId) {
    const layer = layers.find((l) => l.id === id);
    if (!layer) return;
    if (layer.isAvailable && !layer.isAvailable()) return;
    layer.toggle();
    reflect();
    onChange();
  }

  if (!container || !btn) return { toggleLayer, reflect };

  for (const l of layers) {
    const el = container.querySelector<HTMLElement>(`[data-layer="${l.id}"]`);
    if (el) elByLayer.set(l.id, el);
  }
  reflect();

  registerPanel("layers", () => container.classList.add("collapsed"));

  btn.addEventListener("pointerup", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (container.classList.contains("collapsed")) {
      container.classList.remove("collapsed");
      setOpenPanel("layers");
    } else {
      closePanel("layers");
    }
  });

  for (const [id, el] of elByLayer) {
    el.addEventListener("pointerup", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleLayer(id);
    });
  }

  return { toggleLayer, reflect };
}
