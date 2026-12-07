import { defineCategory, type QuestionPoolItem } from "./questionMatching";

export const EXPANDED_QUESTION_ITEMS: readonly QuestionPoolItem[] = [
  // =========================================================================
  // THIN GROUP EXPANSIONS (bringing every group to >= 6-10+ cards)
  // =========================================================================
  ...defineCategory("ingredient", "foods", [
    { id: "exp-ing-01", angle: "pos", text: "What ingredient makes almost any savory dish better?" },
    { id: "exp-ing-02", angle: "neg", text: "What ingredient ruins a baked potato instantly?" },
    { id: "exp-ing-03", angle: "neutral", text: "What ingredient is always sitting in your fridge?" },
    { id: "exp-ing-04", angle: "weird", text: "What ingredient sounds disgusting in ice cream?" },
    { id: "exp-ing-05", angle: "random", text: "What ingredient would you add to a late-night grilled cheese?" },
    { id: "exp-ing-06", angle: "pos", text: "What ingredient do you put way too much of when cooking?" },
    { id: "exp-ing-07", angle: "neg", text: "What ingredient do you always pick off your plate?" },
  ]),

  ...defineCategory("city", "places", [
    { id: "exp-city-01", angle: "pos", text: "Which city would you fly to just for the food?" },
    { id: "exp-city-02", angle: "neg", text: "Which city would you hate to drive a car through?" },
    { id: "exp-city-03", angle: "neutral", text: "Name a major city everyone has on their bucket list." },
    { id: "exp-city-04", angle: "weird", text: "Which city feels like a movie set in real life?" },
    { id: "exp-city-05", angle: "random", text: "Which city would you wake up in if you blacked out at the airport?" },
    { id: "exp-city-06", angle: "pos", text: "Which city has the best skyline at night?" },
    { id: "exp-city-07", angle: "neg", text: "Which famous city is the biggest tourist trap?" },
  ]),

  ...defineCategory("drink", "foods", [
    { id: "exp-drink-01", angle: "neutral", text: "What drink do you order without even looking at the menu?" },
    { id: "exp-drink-02", angle: "weird", text: "What drink tastes like pure childhood nostalgia?" },
    { id: "exp-drink-03", angle: "random", text: "What drink would you hand an alien to explain Earth?" },
    { id: "exp-drink-04", angle: "neg", text: "What popular drink tastes like cough syrup?" },
  ]),

  ...defineCategory("celebrity_name", "island_person", [
    { id: "exp-celeb-01", angle: "neg", text: "Which celebrity would you least trust with the aux cord?" },
    { id: "exp-celeb-02", angle: "neutral", text: "Which celebrity is famous literally everywhere on Earth?" },
    { id: "exp-celeb-03", angle: "weird", text: "Which celebrity is definitely three raccoons in a trench coat?" },
    { id: "exp-celeb-04", angle: "random", text: "Which celebrity would you want on your pub trivia team?" },
    { id: "exp-celeb-05", angle: "pos", text: "Which celebrity seems like they'd be the nicest in real life?" },
  ]),

  ...defineCategory("venue", "spicy_scenarios", [
    { id: "exp-venue-01", angle: "pos", text: "Where would you throw a birthday party on five minutes' notice?" },
    { id: "exp-venue-02", angle: "neutral", text: "Where do you end up at 2 AM on a good night out?" },
    { id: "exp-venue-03", angle: "weird", text: "Where is the weirdest place to run into your high school teacher?" },
    { id: "exp-venue-04", angle: "random", text: "Where would you hide during a zombie outbreak in town?" },
  ]),

  ...defineCategory("screen_star", "island_person", [
    { id: "exp-star-01", angle: "pos", text: "Which actor would you send to talk your way into a sold-out show?" },
    { id: "exp-star-02", angle: "neg", text: "Which actor would make the absolute worst babysitter?" },
    { id: "exp-star-03", angle: "neutral", text: "Which actor's name do you see on every other movie poster?" },
    { id: "exp-star-04", angle: "random", text: "Which actor would play the villain in a movie about your friend group?" },
  ]),

  ...defineCategory("kink", "spicy_confessions", [
    { id: "exp-kink-01", angle: "neutral", text: "What kink is way more common than people admit?", spicy: true },
    { id: "exp-kink-02", angle: "random", text: "What kink could you easily turn into a Halloween costume?", spicy: true },
    { id: "exp-kink-03", angle: "pos", text: "What kink sounds intimidating until you actually try it?", spicy: true },
    { id: "exp-kink-04", angle: "neg", text: "What kink is an instant mood killer for you?", spicy: true },
  ]),

  ...defineCategory("pickup_line", "spicy_confessions", [
    { id: "exp-pickup-01", angle: "pos", text: "What pickup line is so smooth it might actually work?", spicy: true },
    { id: "exp-pickup-02", angle: "neutral", text: "What's the most classic cheesy pickup line everyone knows?", spicy: true },
    { id: "exp-pickup-03", angle: "random", text: "What pickup line would you dare a friend to say to a bartender?", spicy: true },
  ]),

  ...defineCategory("sex_position", "spicy_confessions", [
    { id: "exp-sexpos-01", angle: "neutral", text: "What sex position is everyone's reliable default?", spicy: true },
    { id: "exp-sexpos-02", angle: "weird", text: "What sex position requires way too much cardio?", spicy: true },
    { id: "exp-sexpos-03", angle: "random", text: "What sex position should come with a safety briefing?", spicy: true },
  ]),

  ...defineCategory("dating_behavior", "spicy_confessions", [
    { id: "exp-datebeh-01", angle: "neutral", text: "What classic first-date move do people always overthink?", spicy: true },
    { id: "exp-datebeh-02", angle: "random", text: "What dating-app habit screams 'I'm bored at 1 AM'?", spicy: true },
  ]),

  ...defineCategory("num_percentage", "numbers_small", [
    { id: "exp-pct-01", angle: "pos", text: "What % of your friends would you trust with your unlocked phone?" },
    { id: "exp-pct-02", angle: "neg", text: "What % of your weekend plans do you actually end up cancelling?" },
    { id: "exp-pct-03", angle: "pos", text: "What % of your body count would you admit to on a first date?", spicy: true },
    { id: "exp-pct-04", angle: "weird", text: "What % of your flirting is just bullying the other person?", spicy: true },
  ]),

  ...defineCategory("num_year", "numbers_small", [
    { id: "exp-year-01", angle: "random", text: "Which year had the best memes?" },
    { id: "exp-year-02", angle: "neg", text: "What year did you make your worst haircut decision?" },
  ]),

  // =========================================================================
  // NEW UNIVERSAL CATEGORIES (8 cards each, covering all 5 angles)
  // =========================================================================
  ...defineCategory("brand_or_store", "things_objects", [
    { id: "exp-brand-01", angle: "pos", text: "Which brand or store actually deserves its cult following?" },
    { id: "exp-brand-02", angle: "neg", text: "Which brand or store is wildly overpriced for what it sells?" },
    { id: "exp-brand-03", angle: "neutral", text: "Which brand or store do you end up buying from every month?" },
    { id: "exp-brand-04", angle: "weird", text: "Which brand logo would look funniest as a neck tattoo?" },
    { id: "exp-brand-05", angle: "random", text: "Which store could you live inside for a whole week?" },
    { id: "exp-brand-06", angle: "pos", text: "Which brand would you happily accept a lifetime sponsorship from?" },
    { id: "exp-brand-07", angle: "neg", text: "Which store do you walk out of feeling personally insulted by the prices?" },
    { id: "exp-brand-08", angle: "weird", text: "Which brand would be the funniest sponsor for a funeral?" },
  ]),

  ...defineCategory("hobby_or_skill", "things_objects", [
    { id: "exp-hobby-01", angle: "pos", text: "What hobby or skill makes someone instantly 10x cooler?" },
    { id: "exp-hobby-02", angle: "neg", text: "What hobby or skill is a massive red flag on a dating profile?" },
    { id: "exp-hobby-03", angle: "neutral", text: "What hobby or skill do you wish you had more time for?" },
    { id: "exp-hobby-04", angle: "weird", text: "What hobby screams 'I have too much free time and zero supervision'?" },
    { id: "exp-hobby-05", angle: "random", text: "What skill would you download into your brain Matrix-style?" },
    { id: "exp-hobby-06", angle: "neg", text: "What skill do people love bragging about that isn't actually impressive?" },
    { id: "exp-hobby-07", angle: "pos", text: "What hobby is the best excuse to avoid socializing?" },
    { id: "exp-hobby-08", angle: "weird", text: "What skill would save your life in a medieval village?" },
  ]),

  ...defineCategory("time_of_day", "things_objects", [
    { id: "exp-time-01", angle: "pos", text: "What time of day do you feel the most alive?" },
    { id: "exp-time-02", angle: "neg", text: "What time of day should be legally banned for meetings?" },
    { id: "exp-time-03", angle: "neutral", text: "What time do you usually actually fall asleep?" },
    { id: "exp-time-04", angle: "weird", text: "What time of day do your worst life decisions happen?" },
    { id: "exp-time-05", angle: "random", text: "At what exact hour does a 'quick nap' ruin your entire week?" },
    { id: "exp-time-06", angle: "pos", text: "What is the peak hour for ordering questionable takeout?" },
    { id: "exp-time-07", angle: "neg", text: "What time of day hits you with existential dread?" },
    { id: "exp-time-08", angle: "weird", text: "What time of day does water taste the best?" },
  ]),

  ...defineCategory("sport_or_activity", "things_objects", [
    { id: "exp-sport-01", angle: "pos", text: "What sport or activity is way more fun to watch than people admit?" },
    { id: "exp-sport-02", angle: "neg", text: "What sport or activity looks miserable from start to finish?" },
    { id: "exp-sport-03", angle: "neutral", text: "What sport or activity did you actually enjoy in school?" },
    { id: "exp-sport-04", angle: "weird", text: "What sport or activity would be hilarious in zero gravity?" },
    { id: "exp-sport-05", angle: "random", text: "What sport would you enter in the Olympics if there were no qualifying?" },
    { id: "exp-sport-06", angle: "neg", text: "What activity sounds relaxing until your back starts hurting?" },
    { id: "exp-sport-07", angle: "pos", text: "What sport has the best highlight reels?" },
    { id: "exp-sport-08", angle: "weird", text: "What activity gets weirdly competitive in five minutes?" },
  ]),

  ...defineCategory("clothing_item", "things_objects", [
    { id: "exp-cloth-01", angle: "pos", text: "What piece of clothing instantly makes someone look put-together?" },
    { id: "exp-cloth-02", angle: "neg", text: "What piece of clothing should be banned in public?" },
    { id: "exp-cloth-03", angle: "neutral", text: "What piece of clothing do you own way too many of?" },
    { id: "exp-cloth-04", angle: "weird", text: "What piece of clothing looks normal at home and unhinged in public?" },
    { id: "exp-cloth-05", angle: "random", text: "What item of clothing would you rescue first in a house fire?" },
    { id: "exp-cloth-06", angle: "pos", text: "What piece of clothing is pure comfort?" },
    { id: "exp-cloth-07", angle: "neg", text: "What fashion trend did you wear that haunts you today?" },
    { id: "exp-cloth-08", angle: "weird", text: "What piece of clothing feels illegal to wear without socks?" },
  ]),

  ...defineCategory("excuse_or_lie", "table_players", [
    { id: "exp-excuse-01", angle: "pos", text: "What's the most believable excuse for being 30 minutes late?" },
    { id: "exp-excuse-02", angle: "neg", text: "What's the most overused excuse people give to cancel plans?" },
    { id: "exp-excuse-03", angle: "neutral", text: "What's a harmless white lie everyone tells their parents?" },
    { id: "exp-excuse-04", angle: "weird", text: "What's the weirdest excuse you've used to get out of work or school?" },
    { id: "exp-excuse-05", angle: "random", text: "What's the first lie you'd tell if a cop pulled you over?" },
    { id: "exp-excuse-06", angle: "neg", text: "What's the worst excuse for not texting back for three days?" },
    { id: "exp-excuse-07", angle: "pos", text: "What's the smoothest excuse to leave a terrible party early?" },
    { id: "exp-excuse-08", angle: "weird", text: "What's a lie you told as a kid that spiraled out of control?" },
  ]),
];
