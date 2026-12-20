/**
 * Storage abstraction layer.
 * Uses local server disk under /server/uploads by default and can be swapped to S3/GCS/Cloudinary.
 */
export function buildUploadRecord(folder, file, altText = '') {
  return {
    image_url: `/uploads/${folder}/${file.filename}`,
    alt_text: altText || file.originalname || 'Product image',
    storage_provider: 'local',
    mime_type: file.mimetype,
    file_size: file.size,
  };
}
