/**
 * URL de Google Fonts CSS para las tipografías seleccionadas.
 * Sanitiza cada nombre contra inyección de parámetros o CSS antes de construir la URL.
 */
export function buildGoogleFontsUrl(fonts: string[]) {
    const clean = fonts
        .map((f) => (f || '').replace(/[^a-zA-Z0-9\s\-]/g, '').trim().slice(0, 50))
        .filter(Boolean)
    const unique = [...new Set(clean)]
    if (unique.length === 0) {
        return 'https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800;900&display=swap'
    }
    const params = unique
        .map((f) => `family=${encodeURIComponent(f).replace(/%20/g, '+')}:wght@400;500;600;700;800;900`)
        .join('&')
    return `https://fonts.googleapis.com/css2?${params}&display=swap`
}
