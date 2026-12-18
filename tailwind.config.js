/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './index.html',
    './js/**/*.js'
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Plus Jakarta Sans', 'system-ui', '-apple-system', 'sans-serif'],
        display: ['Unbounded', 'Plus Jakarta Sans', 'system-ui', 'sans-serif'],
        mono: ['Plus Jakarta Sans', 'ui-monospace', 'SFMono-Regular', 'monospace']
      },
      colors: {
        canvas: '#090B0E',
        surface: '#11151C',
        elevated: '#171D27',
        line: '#252E3D',
        'line-strong': '#334155',
        brand: {
          DEFAULT: '#02c3f9',
          hover: '#38d2ff',
          deep: '#0284c7',
          soft: '#7dd3fc'
        }
      }
    }
  },
  plugins: []
};
