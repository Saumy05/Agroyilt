'use strict';
/**
 * Admin photos and ID documents on Cloudinary. ID documents are stored as "authenticated" assets: they have no public
 * address, and are opened only through a link signed here that stops working after a few minutes.
 */
const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const LINK_MINUTES = 5;

const uploadPhoto = async (dataUri) => {
  const r = await cloudinary.uploader.upload(dataUri, { folder: 'admin-photos', resource_type: 'image' });
  return { url: r.secure_url, publicId: r.public_id };
};

const uploadIdProof = async (dataUri) => {
  const r = await cloudinary.uploader.upload(dataUri, { folder: 'admin-id-proofs', resource_type: 'image', type: 'authenticated' });
  return { publicId: r.public_id, format: r.format };
};

const idProofLink = (file) => cloudinary.utils.private_download_url(file.publicId, file.format, {
  resource_type: 'image', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + LINK_MINUTES * 60
});

/** Best effort: a leftover file is not worth failing a save for. */
const removeIdProof = async (file) => {
  if (!file?.publicId) return;
  try {
    await cloudinary.uploader.destroy(file.publicId, { resource_type: 'image', type: 'authenticated', invalidate: true });
  } catch (err) {
    console.warn('[adminDocuments] could not remove an ID proof:', err.message);
  }
};

module.exports = { LINK_MINUTES, uploadPhoto, uploadIdProof, idProofLink, removeIdProof };
