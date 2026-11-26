export const NEW_CHECKOUT = 'new_checkout';

export enum Flag {
  DarkMode = 'dark_mode',
  Search = 'search_v2',
}

export const FLAGS = {
  banner: 'banner_color',
  limit: 'max_items',
} as const;

export const PAGE_FLAGS = ['promo_strip', 'footer_links'] as const;
