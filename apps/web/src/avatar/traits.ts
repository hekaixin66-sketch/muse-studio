export type MusePalette = {
  bg: string
  hood: string
  hoodShade: string
  hoodDeep: string
  stroke: string
  face: string
  blush: string
  accent: string
}

// Curated collectible-plush studio palettes (oat-cream primary + soft Japanese stationery hues)
export const MUSE_PALETTES: MusePalette[] = [
  // Signature warm oat plush (inspired by official Muse mascot)
  {
    bg: '#232422',
    hood: '#F1E8DA',
    hoodShade: '#E2D4BE',
    hoodDeep: '#D4C2A6',
    stroke: '#BDA98D',
    face: '#FFF4E8',
    blush: '#EFA9A0',
    accent: '#285648',
  },
  // Sakura cream
  {
    bg: '#2A2326',
    hood: '#F6E2E5',
    hoodShade: '#E9C9CE',
    hoodDeep: '#DBB2B9',
    stroke: '#C4949D',
    face: '#FFF6F0',
    blush: '#EC9DAC',
    accent: '#A94D63',
  },
  // Mist blue
  {
    bg: '#20262E',
    hood: '#E1ECF4',
    hoodShade: '#C9DCEA',
    hoodDeep: '#B3CCE0',
    stroke: '#90AFC8',
    face: '#FFF6ED',
    blush: '#EEA8A8',
    accent: '#32669A',
  },
  // Sage matcha
  {
    bg: '#212722',
    hood: '#E4ECE0',
    hoodShade: '#CEDCC8',
    hoodDeep: '#B9CCB1',
    stroke: '#96AE8E',
    face: '#FFF6EC',
    blush: '#EEABA1',
    accent: '#3F6E57',
  },
  // Soft iris
  {
    bg: '#26232E',
    hood: '#EAE4F3',
    hoodShade: '#D7CBE7',
    hoodDeep: '#C3B4DB',
    stroke: '#A392C1',
    face: '#FFF5EF',
    blush: '#EB9FB6',
    accent: '#735397',
  },
  // Almond honey
  {
    bg: '#2A261F',
    hood: '#F6EBD4',
    hoodShade: '#E9D7B2',
    hoodDeep: '#DCC393',
    stroke: '#C2A670',
    face: '#FFF7ED',
    blush: '#EEAA9A',
    accent: '#925A12',
  },
  // Mineral mint
  {
    bg: '#1F2827',
    hood: '#DFEFEA',
    hoodShade: '#C4E0D8',
    hoodDeep: '#ABD0C6',
    stroke: '#87B3A7',
    face: '#FFF6ED',
    blush: '#EDAAA5',
    accent: '#23805B',
  },
  // Warm peach
  {
    bg: '#2B2320',
    hood: '#F6E5DC',
    hoodShade: '#EAD0C2',
    hoodDeep: '#DDB8A6',
    stroke: '#C39A86',
    face: '#FFF6EF',
    blush: '#EA9A91',
    accent: '#B35337',
  },
  // Cocoa oat
  {
    bg: '#25211E',
    hood: '#E9DFD6',
    hoodShade: '#D8C8BA',
    hoodDeep: '#C6B2A1',
    stroke: '#AA937F',
    face: '#FFF4E9',
    blush: '#EAA59C',
    accent: '#7A543E',
  },
  // Slate cloud
  {
    bg: '#22252A',
    hood: '#E6E9EE',
    hoodShade: '#D3D9E2',
    hoodDeep: '#BFC8D4',
    stroke: '#9DA9BA',
    face: '#FFF6EE',
    blush: '#ECA6AB',
    accent: '#4C5F78',
  },
  // Warm oat variant (higher frequency for brand cohesion)
  {
    bg: '#222320',
    hood: '#EFE6D7',
    hoodShade: '#E0D2BC',
    hoodDeep: '#D0BEA1',
    stroke: '#B8A284',
    face: '#FFF4E7',
    blush: '#EEA8A0',
    accent: '#32669A',
  },
  // Lilac mist
  {
    bg: '#29222B',
    hood: '#F1E3F3',
    hoodShade: '#E1CBE4',
    hoodDeep: '#D0B4D5',
    stroke: '#B493BA',
    face: '#FFF5EF',
    blush: '#EC9DB6',
    accent: '#824E8C',
  },
]

export function hashAccountId(str: string): number {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export type MuseTraits = {
  hash: number
  palette: MusePalette
  earType: number // 0 classic smooth, 1 cat, 2 bunny, 3 bear, 4 sprout, 5 ribbon, 6 antenna
  detailType: number // 0 clean, 1 bang tuft, 2 scarf, 3 star pin
  blinkOffset: number
  breathOffset: number
}

export function getMuseTraits(accountId: string): MuseTraits {
  const h = hashAccountId(accountId)
  return {
    hash: h,
    palette: MUSE_PALETTES[h % MUSE_PALETTES.length],
    earType: (h >>> 4) % 7,
    detailType: (h >>> 8) % 4,
    blinkOffset: ((h >>> 12) % 100) / 100,
    breathOffset: ((h >>> 18) % 100) / 100,
  }
}
