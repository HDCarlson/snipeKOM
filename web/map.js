import { decode } from './polyline.js';

/* global L */
export function createMap(el, { onPick, onSelect }) {
  const map = L.map(el, { zoomControl: false }).setView([39.5, -98.35], 4);
  L.control.zoom({ position: 'topright' }).addTo(map);
  // Topographic basemap (Esri World Topo Map) for the trail-guide look.
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, USGS, &copy; OpenStreetMap contributors',
  }).addTo(map);

  let marker = null, circle = null;
  const segLayer = L.layerGroup().addTo(map);
  const lines = new Map();
  map.on('click', (e) => onPick([e.latlng.lat, e.latlng.lng]));

  return {
    setArea(center, radius, fit) {
      if (!marker) {
        circle = L.circle(center, { radius, color: '#b4512b', weight: 3, dashArray: '1 7', lineCap: 'round', fillColor: '#b4512b', fillOpacity: 0.05, interactive: false }).addTo(map);
        marker = L.circleMarker(center, { radius: 7, color: '#fbf8f1', weight: 3, fillColor: '#b4512b', fillOpacity: 1, interactive: false }).addTo(map);
      } else {
        marker.setLatLng(center);
        circle.setLatLng(center);
        circle.setRadius(radius);
      }
      if (fit) map.fitBounds(circle.getBounds(), { padding: [16, 16] });
    },
    showSegments(results, colorFor) {
      segLayer.clearLayers();
      lines.clear();
      for (const r of results) {
        const pts = decode(r.poly);
        if (pts.length < 2) continue;
        L.polyline(pts, { color: '#fbf8f1', weight: 9, opacity: 0.9, interactive: false }).addTo(segLayer); // cream halo
        const line = L.polyline(pts, { color: colorFor(r), weight: 5, opacity: 0.95, lineCap: 'round' });
        line.on('click', (e) => { L.DomEvent.stopPropagation(e); onSelect(r.id); });
        line.bindTooltip(r.name, { sticky: true });
        line.addTo(segLayer);
        lines.set(r.id, line);
      }
    },
    highlight(id, fly) {
      for (const [k, l] of lines) l.setStyle({ weight: k === id ? 9 : 5, opacity: !id || k === id ? 0.95 : 0.4 });
      const line = lines.get(id);
      if (line) {
        line.bringToFront();
        if (fly) map.fitBounds(line.getBounds(), { padding: [40, 40], maxZoom: 17 });
      }
    },
    invalidate: () => map.invalidateSize(),
  };
}
