/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        obsidian: {
          950: "#0b0b0e",
          900: "#121217",
          800: "#1a1a21",
          700: "#25252f",
        },
        ember: {
          400: "#ff9e4f",
          500: "#ff7a1a",
          600: "#e85d04",
        },
      },
    },
  },
  plugins: [],
};
