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
}

export interface LayersControl {
  toggleLayer: (id: LayerId) => void;
}

export function setupLayersControl(layers: LayerSpec[], onChange: () => void): LayersControl {
  const container = document.getElementById("layers-control");
  const btn = document.getElementById("layers-btn");
  const elByLayer = new Map<LayerId, HTMLElement>();

  function reflect() {
    for (const l of layers) {
      elByLayer.get(l.id)?.classList.toggle("active", l.isOn());
    }
  }

  function toggleLayer(id: LayerId) {
    const layer = layers.find((l) => l.id === id);
    if (!layer) return;
    layer.toggle();
    reflect();
    onChange();
  }

  if (!container || !btn) return { toggleLayer };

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

  return { toggleLayer };
}
