// The CSS variable sheet is generated from these reference values.
export const color = {
  ink: '#1A1915',
  paper: '#F6F4EF',
  card: '#FFFFFF',
  line: '#E4E0D7',
  divider: '#ECE8E0',
  controlBorder: '#DCD7CC',
  secondary: '#57534A',
  muted: '#6B665C',
  link: '#1F4FB8',
  linkHover: '#163B8C',
  orange: '#E8590C',
  orangeDark: '#C2410C',
  brand: '#2E5A2F',
  done: '#2F7D4A',
  doneBg: '#E5F0E8',
  doneText: '#1E5A33',
  onsite: '#C2410C',
  onsiteBg: '#FDEBDD',
  onsiteText: '#9A3A06',
  driving: '#1F4FB8',
  drivingBg: '#E7EDFA',
  drivingText: '#1A44A0',
  attention: '#D9A021',
  attentionBg: '#FBF0D6',
  attentionText: '#6B4605',
  late: '#B42318',
  lateBg: '#FBE4E1',
  lateText: '#A3241A'
} as const;

export const space = { 4: 4, 8: 8, 12: 12, 16: 16, 24: 24, 40: 40 } as const;
export const radius = { button: 8, card: 12, fieldButton: 14, fieldCard: 16 } as const;
export const controlSize = { office: 40, field: 56, minimumTouch: 44 } as const;

export const type = {
  title: { fontFamily: 'Barlow-SemiBold', fontSize: 34, lineHeight: 37.4, letterSpacing: 0 },
  number: { fontFamily: 'Barlow-SemiBold', fontSize: 30, lineHeight: 33, letterSpacing: 0 },
  section: { fontFamily: 'Barlow-SemiBold', fontSize: 20, lineHeight: 29, letterSpacing: 0 },
  phone: { fontFamily: 'Inter-Regular', fontSize: 16, lineHeight: 23.2, letterSpacing: 0 },
  office: { fontFamily: 'Inter-Regular', fontSize: 14, lineHeight: 20.3, letterSpacing: 0 },
  officeEmphasis: { fontFamily: 'Inter-SemiBold', fontSize: 14, lineHeight: 20.3, letterSpacing: 0 },
  label: { fontFamily: 'Inter-SemiBold', fontSize: 12, lineHeight: 17.4, letterSpacing: 0.96, textTransform: 'uppercase' }
} as const;
