/**
 * Every piece of storefront wording an administrator can change.
 *
 * `fallback` is the wording the website ships with. The website keeps its own
 * copy of these (frontend/web/src/lib/site-text.ts) and shows it when no row
 * exists, so keep the two in step when you change one.
 */
export type SiteTextDefinition = {
  key: string;
  /** The section of the website it belongs to, in page order. */
  group: string;
  /** What an administrator calls it. */
  label: string;
  /** Where on the website it shows, in plain words. */
  where: string;
  fallback: string;
  maxLength: number;
  /** How many lines it may take. Lines are broken on purpose, one per line of the headline. */
  maxLines: number;
};

const text = (
  key: string,
  group: string,
  label: string,
  where: string,
  fallback: string,
  maxLength: number,
  maxLines = 1,
): SiteTextDefinition => ({ key, group, label, where, fallback, maxLength, maxLines });

export const SITE_TEXT_GROUPS = [
  'Top bar',
  'Opening banner',
  'Categories',
  'New arrivals',
  'Delivery strip',
  'Campaign film',
  'Lookbook',
  'Brand story',
  'Membership',
  'Seen on the street',
  'Footer',
] as const;

export const SITE_TEXTS: readonly SiteTextDefinition[] = [
  text('bar.1', 'Top bar', 'Message 1', 'The thin black bar above the menu, first message. Not shown while an offer is running.', 'Delivery across Nepal', 60),
  text('bar.2', 'Top bar', 'Message 2', 'The thin black bar above the menu, second message.', 'Cash on delivery available', 60),
  text('bar.3', 'Top bar', 'Message 3', 'The thin black bar above the menu, third message.', 'Visit the store in Boudha, Kathmandu', 60),

  text('home.hero.title', 'Opening banner', 'Big headline', 'Home page, over the opening video. Each word goes on its own line.', 'Break Rules Repeat', 40),
  text('home.hero.cta', 'Opening banner', 'Button', 'Home page, the button on the opening video. During an offer the button talks about the offer instead.', 'Shop new arrivals', 28),

  text('home.categories.eyebrow', 'Categories', 'Small label', 'Home page, the small grey line above “Shop by category”.', 'The collection', 30),
  text('home.categories.title', 'Categories', 'Heading', 'Home page, the heading above the category photos.', 'Shop by category', 40),
  text('home.categories.link', 'Categories', 'Link', 'Home page, the link at the right of that heading.', 'Shop all', 24),

  text('home.arrivals.eyebrow', 'New arrivals', 'Small label', 'Home page, the small grey line above “New arrivals”.', 'Just dropped', 30),
  text('home.arrivals.title', 'New arrivals', 'Heading', 'Home page, the heading above the newest products.', 'New arrivals', 40),
  text('home.arrivals.link', 'New arrivals', 'Link', 'Home page, the link at the right of that heading.', 'View all', 24),

  text('usp.1.title', 'Delivery strip', 'Box 1, title', 'Home page, the row of four boxes under “Shop by category” and “New arrivals”. First box, bold line.', 'Delivery across Nepal', 40),
  text('usp.1.text', 'Delivery strip', 'Box 1, small line', 'First box, the small line under the title.', 'Door-to-door or branch pick-up', 60),
  text('usp.2.title', 'Delivery strip', 'Box 2, title', 'Second box, bold line.', 'Cash on delivery', 40),
  text('usp.2.text', 'Delivery strip', 'Box 2, small line', 'Second box, the small line under the title.', 'Pay the balance when it arrives', 60),
  text('usp.3.title', 'Delivery strip', 'Box 3, title', 'Third box, bold line.', 'Pay by QR', 40),
  text('usp.3.text', 'Delivery strip', 'Box 3, small line', 'Third box, the small line under the title.', 'Scan and pay in full online', 60),
  text('usp.4.title', 'Delivery strip', 'Box 4, title', 'Fourth box, bold line.', 'Visit the store', 40),
  text('usp.4.text', 'Delivery strip', 'Box 4, small line', 'Fourth box, the small line under the title. Usually the shop address.', 'Sambala Complex, Boudha, Kathmandu', 80),

  text('home.film.eyebrow', 'Campaign film', 'Small label', 'Home page, the dark video section, the small line above the headline.', 'The campaign film', 30),
  text('home.film.title', 'Campaign film', 'Headline (computer)', 'Home page, the dark video section, on computers and tablets. Two lines.', 'Shot in the rain.\nMade for the street.', 60, 2),
  text('home.film.titlePhone', 'Campaign film', 'Headline (phone)', 'The same headline on phones. One short word per line, three lines at most.', 'Break\nRules\nRepeat', 30, 3),
  text('home.film.text', 'Campaign film', 'Paragraph', 'Under the headline in the dark video section.', 'Reflective logos, water-beaded shells and hoods up against the weather.', 160),
  text('home.film.link', 'Campaign film', 'Link', 'The link under the paragraph.', 'Shop the collection', 28),

  text('home.lookbook.eyebrow', 'Lookbook', 'Small label', 'Home page, the Lookbook section, the small line above the headline.', 'Lookbook', 30),
  text('home.lookbook.title', 'Lookbook', 'Headline', 'Home page, the Lookbook section, next to the big photo. Two lines.', 'Worn in.\nNot worn out.', 50, 2),
  text('home.lookbook.text', 'Lookbook', 'Paragraph', 'Under the Lookbook headline.', 'Heavyweight fabrics, oversized cuts and graphics that age with you. Built to be lived in, from the first wear to the hundredth.', 240),
  text('home.lookbook.button', 'Lookbook', 'Button', 'The button under the Lookbook paragraph.', 'Shop the collection', 28),

  text('home.story.eyebrow', 'Brand story', 'Small label', 'Home page, the dark “brand story” section, the small line above the headline.', 'The ROGUEON syndicate', 30),
  text('home.story.title', 'Brand story', 'Headline', 'Home page, the dark brand story section. Two lines.', 'Not made\nto blend in.', 50, 2),
  text('home.story.text', 'Brand story', 'Paragraph', 'Under the brand story headline.', 'ROGUEON is an independent clothing project from Kathmandu, built around attitude, restraint and useful form. No costumes. No borrowed identity. Just pieces designed to become yours.', 280),
  text('home.story.button', 'Brand story', 'Button', 'The button under the brand story paragraph.', 'Shop the collection', 28),

  text('home.member.eyebrow', 'Membership', 'Small label', 'Home page, the membership section with the tier cards, the small line above the headline. Only shows once at least one tier is set up.', 'ROGUEON Membership', 30),
  text('home.member.title', 'Membership', 'Headline', 'Home page, the membership section. Two lines.', 'Shop more.\nUnlock more.', 50, 2),
  text('home.member.text', 'Membership', 'Paragraph', 'Under the membership headline. The tier cards themselves are changed in Membership tiers.', 'Every order, online or in store, moves you up a tier. Higher tiers get a bigger discount and a better birthday gift.', 200),
  text('home.member.link', 'Membership', 'Link', 'The link at the right of the membership headline, to the full Membership page.', 'See all member perks', 28),

  text('home.social.title', 'Seen on the street', 'Heading', 'Home page, the heading above the six street photos.', 'Seen on the street', 40),
  text('home.social.link', 'Seen on the street', 'Link', 'Home page, the Instagram link at the right of that heading.', 'Follow on Instagram', 28),

  text('footer.about', 'Footer', 'About us line', 'Bottom of every page, under the ROGUEON logo.', 'Independent streetwear from Kathmandu. Built for city days, late nights and everything after.', 160),
  text('footer.note', 'Footer', 'Bottom line', 'The very bottom of every page, on the right.', 'Pay by QR or cash on delivery · Delivery across Nepal', 90),
];

const byKey = new Map(SITE_TEXTS.map((definition) => [definition.key, definition]));

export function findSiteText(key: string) {
  return byKey.get(key);
}
