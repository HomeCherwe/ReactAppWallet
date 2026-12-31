// GPT looks at a photo no bigger than this anyway
const MAX_SIDE = 2048
const READABLE = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

/**
 * A photo of a receipt, small enough to send: the hosting takes ~4.5 MB per request, and one photo
 * from a phone is often more. Formats the scanner can't read (iPhone's HEIC) become JPEG where the
 * browser can open them. Anything that can't be drawn goes as it is.
 */
export async function shrinkImage(file) {
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
    const readable = READABLE.includes(file.type)
    if (readable && scale === 1 && file.size < 1_000_000) return file
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    const ctx = canvas.getContext('2d')
    // A see-through PNG would turn black in JPEG
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close?.()
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    if (!blob || (readable && blob.size >= file.size)) return file
    return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' })
  } catch {
    return file
  }
}
