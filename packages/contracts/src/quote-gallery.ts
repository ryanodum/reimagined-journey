export interface GallerySource { assetId:string;originKey:string;name:string;source:string;title:string }
export interface GalleryPage { items:GallerySource[]; nextCursor:string|null }
export const galleryChoicesQuery = 'query($quote:ID!,$after:String){quoteGalleryChoices(quoteId:$quote,after:$after){items{assetId originKey name source title} nextCursor}}';
export const galleryReuseCommand = 'mutation($input:ReuseGalleryPhotoInput!){reuseGalleryPhoto(input:$input)}';
export const sellerChoicesQuery = 'query($quote:ID!){quoteSellerChoices(quoteId:$quote){id displayName}}';
