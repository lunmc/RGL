interface IconProps {
  name:
    | 'home'
    | 'cube'
    | 'puzzle'
    | 'package'
    | 'save'
    | 'user'
    | 'coffee'
    | 'gamepad'
    | 'settings'
    | 'download'
    | 'trash'
    | 'folder'
    | 'play'
    | 'plus'
    | 'search'
    | 'refresh'
    | 'chevron-right'
    | 'chevron-down'
    | 'back'
    | 'power'
    | 'shield'
    | 'link'
    | 'upload'
  size?: number
}

const PATHS: Record<IconProps['name'], string> = {
  home: 'M3 10.5 12 3l9 7.5M5.5 9.5V21h13V9.5',
  cube: 'M12 2.8 21 7.4v9.2L12 21.2 3 16.6V7.4l9-4.6ZM3 7.4l9 4.6 9-4.6M12 12v9.2',
  puzzle:
    'M10 4.5a2 2 0 1 1 4 0V6h3.2a1 1 0 0 1 1 1v3.2h1.3a2 2 0 1 1 0 4h-1.3V20a1 1 0 0 1-1 1H14v-1.5a2 2 0 1 0-4 0V21H6.5a1 1 0 0 1-1-1v-3.8H4.2a2 2 0 1 1 0-4h1.3V7a1 1 0 0 1 1-1H10V4.5Z',
  package: 'M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5v-9Zm0 0 8.5 4.5 8.5-4.5M12 12v9',
  save: 'M4 4h11l5 5v11H4V4Zm4 0v5h7V4M8 20v-6h8v6',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-8 9a8 8 0 0 1 16 0',
  coffee: 'M4 8h12v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V8Zm12 1h2a3 3 0 0 1 0 6h-2M7 3v2M11 3v2',
  gamepad:
    'M7.5 7h9a5 5 0 0 1 4.6 7l-1 2.2A2.6 2.6 0 0 1 15.7 17l-1-1.2h-5.4L8.3 17a2.6 2.6 0 0 1-4.4-.8l-1-2.2A5 5 0 0 1 7.5 7Zm.5 3v3M6.5 11.5h3M16 10.6h.01M17.8 12.4h.01',
  settings:
    'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Zm8-3.2a8 8 0 0 0-.2-1.6l2-1.5-2-3.4-2.3 1a8 8 0 0 0-2.7-1.6L14.5 2h-4l-.3 2.5a8 8 0 0 0-2.7 1.6l-2.3-1-2 3.4 2 1.5a8 8 0 0 0 0 3.2l-2 1.5 2 3.4 2.3-1a8 8 0 0 0 2.7 1.6l.3 2.5h4l.3-2.5a8 8 0 0 0 2.7-1.6l2.3 1 2-3.4-2-1.5c.1-.5.2-1 .2-1.6Z',
  download: 'M12 3v12m0 0 4.5-4.5M12 15l-4.5-4.5M4 20h16',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6',
  folder: 'M3 6h6l2 2.5h10V20H3V6Z',
  play: 'M8 5.5v13l11-6.5-11-6.5Z',
  plus: 'M12 5v14M5 12h14',
  search: 'M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Zm5.5-2 5 5',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.6M20 4v7h-7',
  'chevron-right': 'M9 5l7 7-7 7',
  'chevron-down': 'M5 9l7 7 7-7',
  back: 'M20 12H4m0 0 6-6m-6 6 6 6',
  power: 'M12 3v9M6.4 6.4a8 8 0 1 0 11.2 0',
  shield: 'M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6l-7-3Z',
  link: 'M9.5 14.5 14.5 9.5M8 12l-1.6 1.6a3.5 3.5 0 0 0 5 5L13 17M16 12l1.6-1.6a3.5 3.5 0 0 0-5-5L11 7',
  upload: 'M12 20V8m0 0 4.5 4.5M12 8 7.5 12.5M4 20h16'
}

export function Icon({ name, size = 18 }: IconProps) {
  return (
    <svg
      className="nav-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
