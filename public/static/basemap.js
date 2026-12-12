'use strict';

function addStreetBasemap(map, {credit, rasterUrl} = {}) {
  const osmCredit = '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap</a>';
  const vectorCredit = '<a href="https://openfreemap.org/">OpenFreeMap</a> · ' +
    '<a href="https://openmaptiles.org/">© OpenMapTiles</a> · ' + osmCredit;
  const rasterCredit = rasterUrl
    ? '<a href="https://carto.com/attributions">© CARTO</a> · ' + osmCredit
    : osmCredit;
  const raster = L.tileLayer(rasterUrl || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: rasterCredit,
    maxZoom: 19,
  });
  if (rasterUrl || !window.maplibregl || !L.maplibreGL || !window.WebGL2RenderingContext ||
      !document.createElement('canvas').getContext('webgl2')) {
    raster.addTo(map);
    return;
  }

  const vector = L.maplibreGL({
    style: 'https://tiles.openfreemap.org/styles/liberty',
    maxZoom: 19,
    attributionControl: false,
  }).addTo(map);
  const renderer = vector.getMaplibreMap();
  const fallback = setTimeout(() => {
    raster.addTo(map);
    map.removeLayer(vector);
  }, 6500);
  renderer.once('load', () => {
    clearTimeout(fallback);
    if (credit) credit.innerHTML = vectorCredit;
    else map.attributionControl.addAttribution(vectorCredit);
  });
}
