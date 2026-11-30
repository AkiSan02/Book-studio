/**
 * Original story themes for the built-in template writer. All text here was written for Book Studio;
 * it does not reproduce any existing book, franchise or character.
 *
 * Tokens: {name} {they} {They} {them} {their} {Their} {themself}
 * Verb agreement: {is} {was} {has} {s} (adds "s" for she/he/name), {es} (adds "es").
 */
export type ThemeId = "fairy_tale" | "bedtime" | "first_christmas" | "birthday" | "animal_adventure";

export interface ThemeBeat {
  text: string;
  scene: string;
}

export interface Theme {
  id: ThemeId;
  label: string;
  concept: string;
  titleTemplate: string;
  premise: string;
  synopsis: string;
  dedication: string;
  backCover: string;
  outfit: string;
  setting: string;
  palette: string[];
  beats: ThemeBeat[]; // first beat opens, last beat closes; middle beats are selected to fit page count
  endText: string;
}

export const THEMES: Record<ThemeId, Theme> = {
  fairy_tale: {
    id: "fairy_tale",
    label: "Fairy-tale adventure (princess / prince / royal)",
    concept: "The child becomes the kind ruler of a cloud kingdom by helping others.",
    titleTemplate: "{name} and the Kingdom in the Clouds",
    premise: "{name} discovers a little kingdom floating in the clouds, where kindness is the most precious treasure.",
    synopsis:
      "When a ribbon of rainbow light appears outside the window, {name} follows it up to a kingdom in the clouds. Along the way {they} help{s} a shy dragon, a lost star and a sleepy castle, and learn{s} that a true royal heart is a kind one.",
    dedication: "For {name}, whose kindness makes every day sparkle.",
    backCover: "A one-of-a-kind fairy tale starring {name} — where courage, kindness and a little bit of magic save the day.",
    outfit: "a soft lavender cape with golden star buttons and a small golden circlet",
    setting: "a pastel kingdom of floating clouds, rainbow bridges and a castle made of moonstone",
    palette: ["#B9A3E3", "#FFD86B", "#8FD3F4", "#FFB5C8", "#FFFFFF"],
    beats: [
      { text: "One morning, a ribbon of rainbow light wiggled past {name}'s window. \"Follow me!\" it seemed to say.", scene: "The child at a bedroom window, a ribbon of rainbow light curling outside" },
      { text: "{name} climbed the rainbow, step by shiny step, until {they} reached a kingdom made of clouds.", scene: "The child climbing a gentle rainbow staircase into fluffy clouds" },
      { text: "The castle gates opened with a happy chime. \"Welcome, {name}!\" sang the cloud birds.", scene: "Moonstone castle gates opening, small round cloud birds singing" },
      { text: "Inside, the Cloud Queen smiled. \"Our kingdom needs a helper with a kind heart. Will you help us today?\"", scene: "A friendly elderly queen made of soft light greeting the child in a bright hall" },
      { text: "\"Yes!\" said {name}, and the queen placed a little golden circlet on {their} head.", scene: "The child receiving a small golden circlet, cape fluttering" },
      { text: "First, {name} found a tiny dragon hiding behind a cloud. \"I am too shy to fly,\" it whispered.", scene: "A small round mint-green dragon peeking from behind a cloud" },
      { text: "{name} held the dragon's paw and counted, \"One, two, three!\" Together they floated up, up, up.", scene: "The child and the little dragon floating together, both smiling" },
      { text: "Next, {name} saw a little star crying. \"I fell out of the sky and cannot find my way home.\"", scene: "A small glowing star with a sad face sitting on a cloud" },
      { text: "{name} drew a map in the clouds with {their} finger, and the star twinkled all the way back to the sky.", scene: "The child drawing a sparkling map in the air, the star flying upward" },
      { text: "Then the whole castle began to yawn. Its towers drooped. Its windows blinked slowly.", scene: "The moonstone castle looking sleepy, towers gently bending" },
      { text: "{name} sang the softest song {they} knew, and the castle stood tall and bright again.", scene: "The child singing, musical notes floating around the brightening castle" },
      { text: "The Cloud Queen clapped. \"Kindness is the strongest magic of all. You are a true royal, {name}.\"", scene: "The queen and all the creatures cheering for the child" },
      { text: "The dragon, the star and the cloud birds danced with {name} until the sky turned pink.", scene: "A joyful dance on the clouds at sunset" },
      { text: "Then the rainbow carried {name} gently home, just in time for a cozy hug.", scene: "The child sliding down the rainbow toward a warm, glowing home" },
    ],
    endText: "The End — but kindness never ends.",
  },
  bedtime: {
    id: "bedtime",
    label: "Bedtime story",
    concept: "The moon invites the child on a calm night journey that ends in sleep.",
    titleTemplate: "Goodnight, {name}, Sleep Tight",
    premise: "The moon invites {name} on a gentle night-time journey to say goodnight to the whole wide world.",
    synopsis: "As the stars come out, the friendly moon takes {name} on a quiet trip over hills, sea and forest to say goodnight to every sleepy creature — and finally to {themself}.",
    dedication: "For {name}. Sweet dreams, little one.",
    backCover: "A calm, cozy bedtime story made just for {name} — perfect for the last pages of the day.",
    outfit: "soft blue pajamas with tiny yellow moons",
    setting: "a quiet blue night with rolling hills, a calm sea and a twinkling forest",
    palette: ["#2E3A6E", "#F6E7A1", "#7FA7D9", "#C9B6E4", "#FFFFFF"],
    beats: [
      { text: "The sky turned deep blue, and one by one the stars blinked awake. \"Hello, {name},\" whispered the moon.", scene: "A cozy bedroom at dusk, a smiling moon in the window" },
      { text: "\"Would you like to say goodnight to the world?\" asked the moon. {name} nodded and held on tight.", scene: "The child holding the moon's silver ribbon, floating gently" },
      { text: "They floated over the hills, where the sheep were counting each other to sleep.", scene: "Round fluffy sheep on moonlit hills, some already asleep" },
      { text: "\"Goodnight, sheep,\" said {name}. \"Baa,\" yawned the littlest lamb.", scene: "The child waving to a tiny yawning lamb" },
      { text: "They drifted over the sea, where the waves rocked the boats like cradles.", scene: "Small boats bobbing on a calm silver sea" },
      { text: "\"Goodnight, waves,\" said {name}. The water hummed a soft shhh, shhh.", scene: "Gentle waves with a soft glow, the child smiling" },
      { text: "They passed the forest, where owls blinked and the fireflies dimmed their tiny lanterns.", scene: "A twinkling forest with owls and dimming fireflies" },
      { text: "\"Goodnight, owls. Goodnight, fireflies,\" said {name} with a great big yawn.", scene: "The child yawning, fireflies forming a heart" },
      { text: "Even the clouds were tucking themselves in, soft and puffy as pillows.", scene: "Clouds shaped like pillows and blankets" },
      { text: "\"Time to go home,\" said the moon, and carried {name} back through the window.", scene: "The moon gently lowering the child toward the bedroom" },
      { text: "{name} snuggled under {their} warm blanket, as cozy as can be.", scene: "The child tucked in bed with a soft toy" },
      { text: "\"Goodnight, moon,\" whispered {name}. \"Goodnight, {name},\" whispered the moon.", scene: "The child's eyes closing, the moon glowing softly" },
      { text: "And the whole wide world was quiet, warm and sleeping.", scene: "A wide calm night landscape with every creature asleep" },
    ],
    endText: "The End. Sleep tight.",
  },
  first_christmas: {
    id: "first_christmas",
    label: "First Christmas keepsake",
    concept: "A warm keepsake about the child's very first Christmas season.",
    titleTemplate: "{name}'s Very First Christmas",
    premise: "Snow, twinkling lights and lots of love fill {name}'s very first Christmas.",
    synopsis: "From the first snowflake to the brightest star on the tree, {name} discovers the sights, sounds and hugs of a first Christmas season with family.",
    dedication: "For {name}, the brightest gift of all.",
    backCover: "A keepsake story celebrating {name}'s first Christmas — to read this year and treasure for years to come.",
    outfit: "a cozy red knitted sweater with a white snowflake",
    setting: "a snowy little town with warm windows, a decorated tree and soft falling snow",
    palette: ["#C8102E", "#1F6F50", "#F4E3B5", "#FFFFFF", "#8DB6D9"],
    beats: [
      { text: "One chilly morning, the very first snowflake landed on {name}'s nose. Tickle, tickle!", scene: "A baby or young child looking up at falling snow" },
      { text: "{name} saw the whole town sparkle with lights, red and green and gold.", scene: "A small snowy street with glowing windows and string lights" },
      { text: "\"This is your very first Christmas,\" said the people who love {them} most.", scene: "Warm family silhouettes around the child, no faces detailed" },
      { text: "{name} helped hang a shiny ornament on the tree. It jingled hello!", scene: "The child reaching toward a decorated tree" },
      { text: "The kitchen smelled of cinnamon, and {name} got a warm cookie shaped like a star.", scene: "A cozy kitchen with star-shaped cookies" },
      { text: "Outside, {name} made tiny footprints in the soft white snow.", scene: "Small footprints in fresh snow, the child in a knitted hat" },
      { text: "A little robin hopped close to {name} and sang a merry winter song.", scene: "A round robin on a snowy branch singing" },
      { text: "Everyone sang together, and {name} clapped along to the music.", scene: "The child clapping, music notes in the air" },
      { text: "At night, {name} saw the brightest star shine right on top of the tree.", scene: "A glowing star on top of the tree in a dark room" },
      { text: "{name} snuggled close, warm and safe and loved.", scene: "The child wrapped in a soft blanket by the tree" },
      { text: "Of all the gifts that Christmas, the best one was {name}.", scene: "The child sleeping peacefully, snow outside the window" },
    ],
    endText: "The End of a very first Christmas.",
  },
  birthday: {
    id: "birthday",
    label: "Birthday celebration",
    concept: "The child's birthday wish turns the day into a parade of surprises.",
    titleTemplate: "Hooray, It's {name}'s Birthday!",
    premise: "On {name}'s birthday, a single wish sends balloons, music and friends on a joyful parade.",
    synopsis: "{name} wakes up on {their} birthday and makes a wish. Soon balloons are dancing, the garden is singing and everyone is joining a happy birthday parade.",
    dedication: "Happy birthday, {name}! May every wish bring you joy.",
    backCover: "A bright, bouncy birthday story that puts {name} at the center of the celebration.",
    outfit: "a yellow party shirt with confetti dots and a paper crown",
    setting: "a sunny garden filled with balloons, streamers and flowers",
    palette: ["#FFC93C", "#FF6F91", "#6BCB77", "#4D96FF", "#FFFFFF"],
    beats: [
      { text: "Wake up, {name}! Today is a very special day. It is {their} birthday!", scene: "The child waking up to sunlight and a few balloons" },
      { text: "{name} closed {their} eyes and made a wish: \"I wish today could be a parade of happiness!\"", scene: "The child wishing, sparkles around" },
      { text: "Pop! The balloons began to bounce and dance across the room.", scene: "Colorful balloons dancing playfully" },
      { text: "They floated out the door, and {name} followed them into the garden.", scene: "Balloons leading the child into a sunny garden" },
      { text: "The flowers sang \"Happy Birthday, {name}!\" in tiny, tinkly voices.", scene: "Smiling flowers singing" },
      { text: "A parade of friends joined in — a bear with a drum, a duck who could dance and a snail with a horn.", scene: "A gentle parade of friendly animals with instruments" },
      { text: "{name} led the parade with {their} shiny paper crown.", scene: "The child at the front of the parade" },
      { text: "Then {name} saw a cake as tall as a tree, with berries and candles on top.", scene: "A tall whimsical cake with candles" },
      { text: "Everyone counted the candles together, and {name} blew them out with one big breath.", scene: "The child blowing out candles, friends cheering" },
      { text: "\"Hooray for {name}!\" everyone cheered.", scene: "Confetti falling over everyone" },
      { text: "That night, {name} hugged {their} favorite balloon. It had been the happiest day.", scene: "The child in bed holding a balloon string" },
    ],
    endText: "The End. Happy birthday!",
  },
  animal_adventure: {
    id: "animal_adventure",
    label: "Animal adventure",
    concept: "The child helps forest animals prepare a surprise and learns teamwork.",
    titleTemplate: "{name} and the Forest Friends",
    premise: "{name} joins a hedgehog, a fox and a bunny to plan a surprise for the whole forest.",
    synopsis: "When the forest animals need help preparing a surprise, {name} shows everyone that working together makes big things possible.",
    dedication: "For {name}, a friend to every creature, big and small.",
    backCover: "A cheerful adventure where {name} and new forest friends discover the joy of teamwork.",
    outfit: "a green rain jacket with a leaf pattern and little brown boots",
    setting: "a bright friendly forest with mushrooms, a stream and tall trees",
    palette: ["#5B8E55", "#F2C14E", "#E07A5F", "#81B29A", "#FFFFFF"],
    beats: [
      { text: "{name} put on {their} boots and skipped down the path to the friendly forest.", scene: "The child skipping into a sunlit forest" },
      { text: "\"Psst! Over here, {name}!\" called a tiny hedgehog from under a mushroom.", scene: "A small hedgehog peeking from under a big mushroom" },
      { text: "\"We want to make a surprise for the whole forest,\" said the hedgehog, \"but we do not know how.\"", scene: "The hedgehog explaining, a fox and a bunny listening" },
      { text: "\"Let's do it together,\" said {name}. The fox and the bunny cheered.", scene: "The child with the hedgehog, fox and bunny cheering" },
      { text: "The bunny gathered the brightest flowers. {name} helped carry them.", scene: "The bunny and the child carrying flowers" },
      { text: "The fox found smooth stones by the stream, and {name} lined them up like a path.", scene: "A stream with smooth stones arranged in a path" },
      { text: "{name} and the hedgehog rolled acorns into a big, round pile.", scene: "A hedgehog rolling acorns" },
      { text: "Sometimes things tumbled down, but {name} laughed and said, \"Let's try again!\"", scene: "A small pile of acorns tumbling, everyone laughing" },
      { text: "At last, {name} looked around. There was a flower arch, a stone path and a table full of treats.", scene: "A flower arch over a stone path leading to a picnic" },
      { text: "All the forest animals came to see what {name} and friends had made. \"What a wonderful surprise!\"", scene: "Many friendly animals arriving and smiling" },
      { text: "\"We did it together,\" said {name}, and everyone shared a big forest hug.", scene: "A group hug of the child and animals" },
    ],
    endText: "The End. Together is better.",
  },
};

export const THEME_IDS = Object.keys(THEMES) as ThemeId[];
export function isThemeId(v: unknown): v is ThemeId {
  return typeof v === "string" && v in THEMES;
}

export function themeAliases(input: string): ThemeId | null {
  const s = input.toLowerCase();
  if (/(princess|prince|fairy|royal|castle|kingdom)/.test(s)) return "fairy_tale";
  if (/(bed|sleep|night|moon|dream)/.test(s)) return "bedtime";
  if (/(christmas|xmas|holiday|santa|winter)/.test(s)) return "first_christmas";
  if (/(birthday|bday|party)/.test(s)) return "birthday";
  if (/(animal|forest|woodland|zoo|farm)/.test(s)) return "animal_adventure";
  return null;
}
