/* Shared glyph registry, copied from Design System v1.0 references. */
(() => {
  'use strict'
  const $ = (sel, root = document) => root.querySelector(sel)
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
  const SVG = 'http://www.w3.org/2000/svg'
  const svgEl = (tag, attrs = {}, parent) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (parent) parent.append(n); return n }

  const ICONS = {
    play: ['M5 3.5v9l7-4.5z'], pause: ['M5.5 3.5v9M10.5 3.5v9'], stop: ['r:3.5 3.5 9 9'],
    check: ['M3.5 8.5l3 3 6-7'], x: ['M4 4l8 8M12 4l-8 8'],
    'x-circle': ['c:8 8 6.25', 'M6 6l4 4M10 6l-4 4'], 'check-circle': ['c:8 8 6.25', 'M5.5 8.25l1.75 1.75 3.25-3.5'],
    'circle-dashed': ['c:8 8 6.25'],
    link: ['M7 9a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.75.75', 'M9 7a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.75-.75'],
    external: ['M9.5 2.75h3.75v3.75M13.25 2.75L7.5 8.5', 'M11.5 9.5v3a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-7.5a.75.75 0 0 1 .75-.75h3'],
    hand: ['M5.5 8V3.75a1 1 0 0 1 2 0V7.5M7.5 7V2.75a1 1 0 0 1 2 0V7.5M9.5 7.25V3.75a1 1 0 0 1 2 0V9.5a4.25 4.25 0 0 1-4.25 4.25h-.5A3.75 3.75 0 0 1 3.5 11L2.75 9a1 1 0 0 1 1.75-.9L5.5 9.5'],
    eye: ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'c:8 8 2'],
    'eye-check': ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'M6.25 8l1.25 1.25 2.25-2.5'],
    ban: ['c:8 8 6.25', 'M3.6 3.6l8.8 8.8'], gauge: ['M2.5 11a5.5 5.5 0 1 1 11 0', 'M8 11l2.5-3.5'],
    'rotate-ccw': ['M2.75 3.25v3.25H6', 'M3.1 9.75A5.25 5.25 0 1 0 4.3 4.3L2.75 6.5'], slash: ['M11 3L5 13'],
    'arrow-right': ['M3 8h10M9 4l4 4-4 4'], 'arrow-up': ['M8 13V3M4 7l4-4 4 4'], 'arrow-up-2': ['M4 8l4-4 4 4M4 12l4-4 4 4'],
    spinner: ['M8 1.75A6.25 6.25 0 1 1 1.75 8'], hourglass: ['M4 2h8M4 14h8M5 2v2.5L8 8l3-3.5V2M5 14v-2.5L8 8l3 3.5V14'],
    clock: ['c:8 8 6.25', 'M8 4.5V8l2.25 1.5'], bolt: ['f:M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z'],
    'shield-check': ['M8 1.75l5 2v4c0 3-2.25 5.25-5 6.5-2.75-1.25-5-3.5-5-6.5v-4z', 'M5.75 8l1.5 1.5 3-3'],
    'git-branch': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 5 1.5', 'M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5'],
    'git-merge': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 9 1.5', 'M4.5 5v6M4.5 5c0 3 3 4 5.5 4'],
    'git-commit': ['c:8 8 2.5', 'M1.75 8h3.75M10.5 8h3.75'],
    sparkle: ['M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z'], terminal: ['r:1.75 2.75 12.5 10.5', 'M4.75 6.25L6.75 8l-2 1.75M8.5 10h3'],
    'plug-off': ['M2 2l12 12M6 2.5V5M10 2.5V5M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11v3'], activity: ['M1.75 8h2.5l2-5 3.5 10 2-5h2.5'],
    flag: ['M3.5 14V2.5M3.5 2.75h8l-1.75 3 1.75 3h-8'], 'file-text': ['M4 1.75h5.5l3 3v9.5H4zM9.5 1.75v3h3M6 8.5h4.5M6 11h4.5'],
    users: ['c:6 5.5 2.25', 'M2 13.5c.5-2.25 2-3.5 4-3.5s3.5 1.25 4 3.5', 'M10.5 3.5a2.25 2.25 0 0 1 0 4.25M11.75 10.25c1.25.5 2 1.6 2.25 3.25'],
    message: ['M2.25 3.25h11.5v8H7l-3 2.5v-2.5H2.25z'], 'alert-triangle': ['M8 2.25l6.25 11H1.75z', 'M8 6.5v3M8 11.5v.01'],
    'alert-octagon': ['M5.4 1.75h5.2l3.65 3.65v5.2l-3.65 3.65H5.4l-3.65-3.65V5.4z', 'M8 5v3.5M8 10.75v.01'],
    'alert-circle': ['c:8 8 6.25', 'M8 5v3.5M8 10.75v.01'], info: ['c:8 8 6.25', 'M8 7.25v4M8 5v.01'],
    'help-circle': ['c:8 8 6.25', 'M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15M8 11v.01'],
    copy: ['r:5.25 5.25 8.5 8.5', 'M10.75 5.25V3a.75.75 0 0 0-.75-.75H3a.75.75 0 0 0-.75.75v7c0 .4.35.75.75.75h2.25'],
    'chevron-down': ['M4 6l4 4 4-4'], 'chevron-right': ['M6 4l4 4-4 4'], plus: ['M8 3v10M3 8h10'], minus: ['M3 8h10'],
    search: ['c:7 7 4.5', 'M10.5 10.5L14 14'], filter: ['M2 3h12l-4.5 5.5v4.5l-3 1.5v-6z'], lock: ['r:3 7 10 7', 'M5 7V5a3 3 0 0 1 6 0v2'],
    layers: ['M8 2l6 3-6 3-6-3z', 'M2 8l6 3 6-3M2 11l6 3 6-3'], layout: ['r:1.75 2.25 12.5 11.5', 'M6 2.25v11.5M6 6.5h8.25'],
    'share-2': ['c:4 8 1.75', 'c:12 3.5 1.75', 'c:12 12.5 1.75', 'M5.6 7.1l4.8-2.7M5.6 8.9l4.8 2.7'],
    package: ['M8 1.75l5.75 3v6.5L8 14.25l-5.75-3v-6.5z', 'M2.25 4.75L8 7.75l5.75-3M8 7.75v6.5'],
    cpu: ['r:4 4 8 8', 'M6.5 6.5h3v3h-3z', 'M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25'],
    book: ['M2.25 3c2-.75 4-.5 5.75.75 1.75-1.25 3.75-1.5 5.75-.75v10c-2-.75-4-.5-5.75.75-1.75-1.25-3.75-1.5-5.75-.75z', 'M8 3.75v10'],
    settings: ['c:8 8 2', 'c:8 8 4.75', 'M8 1.5v1.75M8 12.75v1.75M1.5 8h1.75M12.75 8h1.75'],
    bell: ['M4 11V7a4 4 0 0 1 8 0v4l1.25 1.5H2.75z', 'M6.5 14h3'], window: ['r:1.75 2.75 12.5 10.5', 'M1.75 5.5h12.5'],
    moon: ['M13.25 9.5A5.5 5.5 0 1 1 6.5 2.75a4.5 4.5 0 0 0 6.75 6.75z'], sun: ['c:8 8 3', 'M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M3.4 12.6l1.05-1.05M11.55 4.45l1.05-1.05'],
    cursor: ['M3 2.5l9.5 4-4 1.5-1.5 4z'], list: ['M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4v.01M2.5 8v.01M2.5 12v.01'],
    more: ['M3.5 8v.01M8 8v.01M12.5 8v.01'], sidebar: ['r:1.75 2.25 12.5 11.5', 'M6 2.25v11.5'],
    maximize: ['M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10'], map: ['r:1.75 3 12.5 10', 'r:7.5 7 5 4.5'],
    database: ['M2.75 4c0-1.25 2.35-2.25 5.25-2.25S13.25 2.75 13.25 4 10.9 6.25 8 6.25 2.75 5.25 2.75 4z', 'M2.75 4v8c0 1.25 2.35 2.25 5.25 2.25s5.25-1 5.25-2.25V4', 'M2.75 8c0 1.25 2.35 2.25 5.25 2.25S13.25 9.25 13.25 8'],
    hexagon: ['M8 1.75l5.4 3.1v6.3L8 14.25l-5.4-3.1v-6.3z'], route: ['c:4 12 1.75', 'c:12 4 1.75', 'M5.75 12H10a2 2 0 0 0 0-4H6a2 2 0 0 1 0-4h4.25'],
  }

  const BATON = {
    baton: ['M3.5 12.5L11.75 4.25', 'c:12.25 3.75 1', 'M3.25 7.5A5.25 5.25 0 0 1 8.5 2.75', 'M12.75 8.5A5.25 5.25 0 0 1 7.5 13.25'],
    check: ['M3.5 8.5l3 3 6-7'],
    'check-circle': ['c:8 8 6.25', 'M5.5 8.25l1.75 1.75 3.25-3.5'],
    x: ['M4 4l8 8M12 4l-8 8'],
    'x-circle': ['c:8 8 6.25', 'M6 6l4 4M10 6l-4 4'],
    'arrow-right': ['M3 8h10M9 4l4 4-4 4'],
    'arrow-left': ['M13 8H3M7 4L3 8l4 4'],
    'chevron-down': ['M4 6l4 4 4-4'],
    'chevron-right': ['M6 4l4 4-4 4'],
    'rotate-ccw': ['M2.75 3.25v3.25H6', 'M3.1 9.75A5.25 5.25 0 1 0 4.3 4.3L2.75 6.5'],
    spinner: ['M8 1.75A6.25 6.25 0 1 1 1.75 8'],
    'shield-check': ['M8 1.75l5 2v4c0 3-2.25 5.25-5 6.5-2.75-1.25-5-3.5-5-6.5v-4z', 'M5.75 8l1.5 1.5 3-3'],
    'git-branch': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 5 1.5', 'M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5'],
    'git-merge': ['c:4.5 3.5 1.5', 'c:4.5 12.5 1.5', 'c:11.5 9 1.5', 'M4.5 5v6M4.5 5c0 3 3 4 5.5 4'],
    terminal: ['r:1.75 2.75 12.5 10.5', 'M4.75 6.25L6.75 8l-2 1.75M8.5 10h3'],
    cpu: ['r:4 4 8 8', 'M6.5 6.5h3v3h-3z', 'M6 1.75V4M10 1.75V4M6 12v2.25M10 12v2.25M1.75 6H4M1.75 10H4M12 6h2.25M12 10h2.25'],
    sparkle: ['M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z'],
    users: ['c:6 5.5 2.25', 'M2 13.5c.5-2.25 2-3.5 4-3.5s3.5 1.25 4 3.5', 'M10.5 3.5a2.25 2.25 0 0 1 0 4.25M11.75 10.25c1.25.5 2 1.6 2.25 3.25'],
    eye: ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'c:8 8 2'],
    'eye-check': ['M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z', 'M6.25 8l1.25 1.25 2.25-2.5'],
    'alert-triangle': ['M8 2.25l6.25 11H1.75z', 'M8 6.5v3M8 11.5v.01'],
    'alert-circle': ['c:8 8 6.25', 'M8 5v3.5M8 10.75v.01'],
    info: ['c:8 8 6.25', 'M8 7.25v4M8 5v.01'],
    'help-circle': ['c:8 8 6.25', 'M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15M8 11v.01'],
    slash: ['M11 3L5 13'],
    copy: ['r:5.25 5.25 8.5 8.5', 'M10.75 5.25V3a.75.75 0 0 0-.75-.75H3a.75.75 0 0 0-.75.75v7c0 .4.35.75.75.75h2.25'],
    search: ['c:7 7 4.5', 'M10.5 10.5L14 14'],
    lock: ['r:3 7 10 7', 'M5 7V5a3 3 0 0 1 6 0v2'],
    layers: ['M8 2l6 3-6 3-6-3z', 'M2 8l6 3 6-3M2 11l6 3 6-3'],
    bell: ['M4 11V7a4 4 0 0 1 8 0v4l1.25 1.5H2.75z', 'M6.5 14h3'],
    window: ['r:1.75 2.75 12.5 10.5', 'M1.75 5.5h12.5'],
    sidebar: ['r:1.75 2.25 12.5 11.5', 'M6 2.25v11.5'],
    moon: ['M13.25 9.5A5.5 5.5 0 1 1 6.5 2.75a4.5 4.5 0 0 0 6.75 6.75z'],
    sun: ['c:8 8 3', 'M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M3.4 12.6l1.05-1.05M11.55 4.45l1.05-1.05'],
    folder: ['M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.5 1.75h5A1.25 1.25 0 0 1 14 6v6.25A1.25 1.25 0 0 1 12.75 13.5h-9.5A1.25 1.25 0 0 1 2 12.25z'],
    'folder-open': ['M2 4.25A1.25 1.25 0 0 1 3.25 3h2.8l1.45 1.75h4.75a1.25 1.25 0 0 1 1.25 1.25v1.25', 'M2 12.25L3.3 7.5a1 1 0 0 1 .96-.75h9.5a.75.75 0 0 1 .73.93l-1.1 4.6a1.25 1.25 0 0 1-1.22.97H3.25A1.25 1.25 0 0 1 2 12.25z'],
    'folder-plus': ['M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.5 1.75h5A1.25 1.25 0 0 1 14 6v6.25A1.25 1.25 0 0 1 12.75 13.5h-9.5A1.25 1.25 0 0 1 2 12.25z', 'M8 7.25v3.5M6.25 9h3.5'],
    compass: ['c:8 8 6.25', 'M10.5 5.5L9 9l-3.5 1.5L7 7z'],
  }


  function icon(name, options) {
    const size = typeof options === 'object' ? options?.size : options
    const dimension = size===20 ? 20 : 16
    const s = svgEl('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ao-icon' })
    if (size) s.dataset.size = size===20 ? 'md' : size
    for (const part of (Object.hasOwn(BATON,name) ? BATON[name] : Object.hasOwn(ICONS,name) ? ICONS[name] : ICONS['help-circle'])) {
      if (part.startsWith('c:')) { const [cx, cy, r] = part.slice(2).split(' '); svgEl('circle', { cx, cy, r, 'vector-effect': 'non-scaling-stroke', ...(name === 'circle-dashed' ? { 'stroke-dasharray': '2.5 2' } : {}) }, s) }
      else if (part.startsWith('r:')) { const [x, y, width, height] = part.slice(2).split(' '); svgEl('rect', { x, y, width, height, rx: '1.5', 'vector-effect': 'non-scaling-stroke' }, s) }
      else if (part.startsWith('f:')) svgEl('path', { d: part.slice(2), fill: 'currentColor', stroke: 'none' }, s)
      else svgEl('path', { d: part, 'vector-effect': 'non-scaling-stroke' }, s)
    }
    if(dimension===20) {
      s.setAttribute('viewBox','0 0 20 20')
      const scale=svgEl('g',{transform:'scale(1.25)'})
      while(s.firstChild) scale.append(s.firstChild)
      s.append(scale)
    }
    return s
  }
  function hydrateIcons(root = document) {
    for (const i of $$('i[data-icon]', root)) {
      const s = icon(i.dataset.icon, i.dataset.size); if (i.hasAttribute('data-spin')) s.setAttribute('data-spin', '')
      i.replaceWith(s)
    }
  }

  globalThis.AOBatonIcons = Object.freeze({icon, hydrateIcons})
})()
