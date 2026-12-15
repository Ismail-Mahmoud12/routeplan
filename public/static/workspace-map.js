'use strict';

const egyptCenter = [27.15, 30.5];
const egyptZoom = 6;

function leafletWorkspaceMap(container, credit, onPick) {
  const map = L.map(container, {scrollWheelZoom: false, attributionControl: false})
    .setView(egyptCenter, egyptZoom);
  addStreetBasemap(map, {credit});
  const layer = L.layerGroup().addTo(map);
  map.on('click', ({latlng}) => {
    const point = latlng.wrap();
    onPick([point.lat, point.lng]);
  });

  let driver;
  return {
    follow(point) { map.setView(point,16,{animate:false}); },
    locate(point, focus) {
      driver?.remove();
      if (!point) return;
      driver = L.circleMarker(point, {radius:10, fillColor:'#c9fa45', fillOpacity:1,
        color:'#101923', weight:4, interactive:false, pane:'markerPane'}).addTo(map);
      if (focus) map.setView(point,16);
    },
    landmark(point, title) {
      const label = document.createElement('span');
      label.textContent = title;
      const icon = L.divIcon({html:label, className:'campus-tag', iconSize:[54,24], iconAnchor:[27,44]});
      L.marker(point, {icon, title:'Horus University', zIndexOffset:2000}).addTo(layer);
    },
    movingPin(point, url, title) {
      const icon = L.icon({iconUrl: url, iconSize: [52,39], iconAnchor: [23,22]});
      const marker = L.marker(point, {icon, title, zIndexOffset: 1000}).addTo(layer);
      return p => marker.setLatLng(p);
    },
    clear: () => layer.clearLayers(),
    fit(points) {
      map.invalidateSize();
      if (points.length) map.fitBounds(points, {padding: [28, 28], maxZoom: 13, animate: false});
      else map.setView(egyptCenter, egyptZoom);
    },
    pin(point, text, detail, hue, depot) {
      const label = document.createElement('span');
      label.textContent = text;
      const icon = L.divIcon({
        html: label, className: 'stop-pin' + (depot ? ' depot' : ''),
        iconSize: [23, 23], iconAnchor: [11, 11],
      });
      const marker = L.marker(point, {icon, title: detail}).addTo(layer);
      if (hue) marker.getElement().style.setProperty('--pin', hue);
      const popup = document.createElement('p');
      popup.textContent = detail;
      marker.bindPopup(popup);
    },
    path(points, hue, estimated) {
      const options = {dashArray: estimated ? '6 6' : null, interactive: false};
      const border = L.polyline(points, {...options, color: '#fff', weight: 9}).addTo(layer);
      const line = L.polyline(points, {...options, color: hue, weight: 6}).addTo(layer);
      return () => { layer.removeLayer(border); layer.removeLayer(line); };
    },
  };
}

function googleWorkspaceMap(container, key, onPick) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail('Google Maps timed out.'), 20000);
    const script = document.createElement('script');
    let map;
    let initialTiles;

    function cleanup() {
      clearTimeout(timeout);
      initialTiles?.remove();
      delete window.routeplanGoogleReady;
      delete window.gm_authFailure;
    }

    function fail(reason = 'Google Maps could not load.') {
      container.dataset.googleFailure = reason;
      cleanup();
      if (map) google.maps.event.clearInstanceListeners(map);
      script.remove();
      container.replaceChildren();
      reject(new Error(reason));
    }

    window.gm_authFailure = () => fail('Google Maps rejected this site or key.');
    window.routeplanGoogleReady = () => {
      const maps = google.maps;
      const position = ([lat, lng]) => ({lat, lng});
      map = new maps.Map(container, {
        center: position(egyptCenter), zoom: egyptZoom, maxZoom: 19, colorScheme: 'LIGHT',
        mapTypeControl: false, streetViewControl: false, fullscreenControl: false,
        zoomControl: true, gestureHandling: 'cooperative', clickableIcons: false,
        backgroundColor: '#e8eaed',
        styles: [
          {featureType: 'water', elementType: 'geometry', stylers: [{color: '#aadaff'}]},
          {featureType: 'poi.park', elementType: 'geometry', stylers: [{color: '#cce8b5'}]},
          {featureType: 'road.local', elementType: 'geometry.fill', stylers: [{color: '#ffffff'}]},
          {featureType: 'road.highway', elementType: 'geometry.fill', stylers: [{color: '#f9dc91'}]},
        ],
      });
      const layers = [];
      const popup = new maps.InfoWindow();
      let pendingFit, driver;
      map.addListener('click', ({latLng}) => {
        if (latLng) onPick([latLng.lat(), latLng.lng()]);
      });
      initialTiles = maps.event.addListenerOnce(map, 'tilesloaded', () => {
        cleanup();
        resolve({
          follow(point) { pendingFit?.remove(); map.setCenter(position(point)); map.setZoom(16); },
          locate(point, focus) {
            driver?.setMap(null);
            if (!point) return;
            driver = new maps.Marker({map, position:position(point), zIndex:99999,
              title:'Courier GPS', icon:{path:maps.SymbolPath.CIRCLE, scale:10,
              strokeColor:'#101923', strokeWeight:4, fillColor:'#c9fa45', fillOpacity:1}});
            if (focus) { map.setCenter(position(point)); map.setZoom(16); }
          },
          landmark(point, title) {
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="54" height="32"><path d="M2 1h50v22H32l-5 7-5-7H2Z" fill="#121416" stroke="#dff19c" stroke-width="2"/></svg>';
            layers.push(new maps.Marker({map, title:'Horus University', position:position(point), zIndex:2000,
              label:{text:title, color:'#dff19c', fontSize:'13px', fontWeight:'700'},
              icon:{url:'data:image/svg+xml,'+encodeURIComponent(svg), anchor:new maps.Point(27,44),
                labelOrigin:new maps.Point(27,12)}}));
          },
          movingPin(point, url, title) {
            const marker = new maps.Marker({map, title, position: position(point), zIndex: 1000,
              optimized: false, icon: {url, scaledSize: new maps.Size(52,39), anchor: new maps.Point(23,22)}});
            layers.push(marker);
            return p => marker.setPosition(position(p));
          },
          clear() {
            popup.close();
            layers.splice(0).forEach(layer => layer.setMap(null));
          },
          fit(points) {
            pendingFit?.remove();
            if (!points.length) {
              map.setCenter(position(egyptCenter));
              map.setZoom(egyptZoom);
              return;
            }
            const bounds = new maps.LatLngBounds();
            points.forEach(point => bounds.extend(position(point)));
            pendingFit = maps.event.addListenerOnce(map, 'idle', () => {
              if (map.getZoom() > 13) map.setZoom(13);
            });
            map.fitBounds(bounds, 28);
          },
          pin(point, text, detail, hue, depot) {
            const marker = new maps.Marker({
              map, position: position(point), title: detail,
              label: {text: String(text), color: '#fff', fontSize: '11px', fontWeight: '700'},
              icon: {
                path: maps.SymbolPath.CIRCLE, scale: depot ? 12 : 10,
                fillColor: depot ? '#c53e43' : hue, fillOpacity: 1,
                strokeColor: '#fff', strokeWeight: 2,
              },
              zIndex: depot ? 2 : 1,
            });
            marker.addListener('click', () => {
              const content = document.createElement('p');
              content.textContent = detail;
              popup.setContent(content);
              popup.open({map, anchor: marker});
            });
            layers.push(marker);
          },
          path(points, hue, estimated) {
            const path = points.map(position);
            const casing = {map, path, clickable: false, strokeColor: '#fff', strokeWeight: 9};
            const line = {...casing, strokeColor: hue, strokeWeight: 6};
            const parts = [];
            if (estimated) {
              line.strokeOpacity = 0.25;
              line.icons = [{
                icon: {path: 'M 0,-1 0,1', strokeColor: hue, strokeWeight: 5, strokeOpacity: 1, scale: 2},
                offset: '0', repeat: '13px',
              }];
            } else {
              parts.push(new maps.Polyline(casing));
            }
            parts.push(new maps.Polyline(line));
            layers.push(...parts);
            return () => parts.forEach(part => part.setMap(null));
          },
        });
      });
    };
    if (window.google?.maps?.Map) {
      window.routeplanGoogleReady();
      return;
    }
    const url = new URL('https://maps.googleapis.com/maps/api/js');
    url.search = new URLSearchParams({key, loading: 'async', callback: 'routeplanGoogleReady', v: 'weekly'});
    script.src = url;
    script.async = true;
    script.onerror = () => fail('Google Maps script unavailable.');
    document.head.append(script);
  });
}

async function createWorkspaceMap(container, credit, onPick) {
  const key = container.dataset.googleMapsKey?.trim();
  if (key) {
    try {
      const map = await googleWorkspaceMap(container, key, onPick);
      credit.hidden = true;
      container.dataset.mapProvider = 'google';
      return map;
    } catch (error) {
      console.warn(error.message);
    }
  }
  if (document.getElementById('tracking')) {
    const notice = document.createElement('p');
    notice.className = 'map-status';
    notice.textContent = (container.dataset.googleFailure || 'Google Maps key missing on Preview.') + ' Showing backup map.';
    container.before(notice);
  }
  container.dataset.mapProvider = 'leaflet';
  return leafletWorkspaceMap(container, credit, onPick);
}

async function fetchStreetGeometry(route, signal, includeTurns = true) {
  const points = [route.depot, ...route.visits.map(visit => visit.point), route.depot];
  const segments = [];
  const turns = [];
  for (let start = 0; start < points.length - 1; start += 29) {
    if (signal.aborted) throw signal.reason;
    const batch = points.slice(start, start + 30);
    const coords = batch.map(([lat, lng]) => lng.toFixed(6) + ',' + lat.toFixed(6)).join(';');
    try {
      const response = await fetch(document.body.dataset.osrm + '/route/v1/driving/' + coords +
        '?overview=full&geometries=geojson&steps=' + includeTurns, {signal});
      if ([408, 504].includes(response.status)) throw new DOMException('Timed out', 'TimeoutError');
      if (!response.ok) throw new Error('Street routing is unavailable.');
      const result = (await response.json()).routes?.[0];
      const pairs = result?.geometry?.coordinates;
      if (!Array.isArray(pairs) || pairs.length < 2) throw new Error('No usable street path returned.');
      segments.push({points: pairs.map(([lng, lat]) => [lat, lng]), estimated: false});
      for (const leg of result.legs || []) {
        for (const step of leg.steps || []) {
          const direction = step.maneuver?.modifier ? ' ' + step.maneuver.modifier : '';
          turns.push((step.maneuver?.type || 'Continue') + direction +
            (step.name ? ' · ' + step.name : '') + ' · ' + Math.round(step.distance) + ' m');
        }
      }
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      segments.push({points: points.slice(start), estimated: true});
      break;
    }
  }
  return {segments, turns};
}

const colors = ['#2468d8', '#00836f', '#7446b4', '#a04c13', '#aa3864', '#067c9b', '#d33d28', '#315481', '#597712', '#c028af', '#009ea2', '#624033'];
const overviewCache = new WeakMap();

async function drawFleetPaths(map, visible, selected, selectedIndex, status, controller) {
  const outline = route => [route.depot, ...route.visits.map(visit => visit.point), route.depot];
  const hue = index => colors[(selected ? selectedIndex : index) % colors.length];
  if (selected) {
    selected.visits.forEach((visit, index) => map.pin(visit.point, index + 1,
      visit.order + ' · ' + visit.kind + (visit.address ? ' · ' + visit.address : ''), hue(0)));
  } else {
    visible.forEach((route, index) => {
      const stop = route.visits.find(v => v.kind === 'delivery');
      if (stop) map.pin(stop.point, index + 1, route.vehicle, hue(index));
    });
  }
  const removeLinks = visible.map((route, i) => map.path(outline(route), hue(i), true));
  status.textContent = 'Loading street geometry…';
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
  let next = 0;
  let complete = 0;
  async function worker() {
    while (!controller.signal.aborted && next < visible.length) {
      const i = next++;
      const route = visible[i];
      let geometry = overviewCache.get(route);
      if (!geometry) {
        if (signal.aborted) continue;
        try {
          geometry = await fetchStreetGeometry(route, signal, false);
        } catch {
          continue;
        }
      }
      if (controller.signal.aborted) return;
      geometry.segments.forEach(segment => map.path(segment.points, hue(i), segment.estimated));
      removeLinks[i]();
      if (!geometry.segments.some(segment => segment.estimated)) {
        overviewCache.set(route, geometry);
        ++complete;
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(3, visible.length)}, worker));
  if (controller.signal.aborted) return;
  status.textContent = complete + '/' + visible.length + ' routes with street geometry from OSRM.' +
    (complete < visible.length ? ' Dashed links indicate unavailable street geometry.' : '');
}
