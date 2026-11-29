/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          '"Noto Sans Tamil"',
          '"Plus Jakarta Sans"',
          'Latha',
          '"Tamil Sangam MN"',
          'system-ui',
          '-apple-system',
          'sans-serif',
        ],
        slab: ['"Zilla Slab"', 'Georgia', 'serif'],
        mono: ['"Zilla Slab"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      colors: {
        paper: {
          DEFAULT: '#FAF5E6',
          card: '#FFFDF5',
          rule: '#DFD3B8',
          deep: '#F2E8CF',
        },
        ink: {
          DEFAULT: '#1C1917',
          muted: '#574C3F',
        },
        turmeric: {
          DEFAULT: '#D99B00',
          bright: '#EAB308',
          soft: '#FEF3C7',
        },
        kumkum: {
          DEFAULT: '#B91C1C',
          dark: '#991B1B',
          soft: '#FEE2E2',
        },
        leaf: {
          DEFAULT: '#15803D',
          dark: '#166534',
          soft: '#DCFCE7',
        },
      },
    },
  },
  plugins: [],
};
