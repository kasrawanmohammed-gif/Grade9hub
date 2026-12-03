import { db } from './db.ts';

export interface SeedChapter5Question {
  chapterNumber: 5;
  questionText: string;
  optionA: string;
  optionB: string;
  optionC: string;
  optionD: string;
  correctOption: 'A' | 'B' | 'C' | 'D';
}

export const CHAPTER_5_TITLE = 'Astronomy';
export const CHAPTER_5_DESCRIPTION =
  'Stars, Galaxies, Solar System & Chapter Review · Comprehensive Question Bank (41 Questions)';

export const CHAPTER_5_QUESTIONS: SeedChapter5Question[] = [
  {
    chapterNumber: 5,
    questionText: 'What is a star?',
    optionA: 'A small rocky body orbiting the Sun',
    optionB: 'A large celestial body that emits heat and light as a result of nuclear reactions',
    optionC: 'A cold cloud of dust that reflects sunlight',
    optionD: 'A natural satellite orbiting a planet',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'In Kurdish culture, the appearance of which star at the beginning of August is a sign of cooling after midnight and the approach of autumn?',
    optionA: 'Al-Thurayya (Pleiades)',
    optionB: 'Polaris',
    optionC: 'Gelawej (Sirius)',
    optionD: 'Proxima Centauri',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText:
      'What does the appearance of the Pleiades star cluster (Al-Thurayya) in September signify?',
    optionA: 'The arrival of summer heat',
    optionB: 'The arrival of cold weather, the rainy season, and the end of summer',
    optionC: 'The longest day of the year',
    optionD: 'A solar eclipse',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: "Which two gases make up most of a star's composition?",
    optionA: 'Oxygen and nitrogen',
    optionB: 'Carbon dioxide and methane',
    optionC: 'Hydrogen and helium',
    optionD: 'Argon and neon',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText: 'How is the energy of stars produced?',
    optionA: 'From burning solid fuel on their surfaces',
    optionB: 'From nuclear reactions in their cores',
    optionC: 'From reflecting light from nearby galaxies',
    optionD: 'From magnetic storms',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'What is the star classification system (O, B, A, F, G, K, M) called, and according to what does it classify stars?',
    optionA: 'Morgan–Keenan system, their luminosity',
    optionB: 'Harvard system, their surface temperature',
    optionC: 'Hubble system, their shape',
    optionD: 'Newtonian system, their mass',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which of the following stars has the highest surface temperature (above 30,000 K)?',
    optionA: 'Red stars (Type M)',
    optionB: 'Yellow stars (Type G)',
    optionC: 'Blue stars (Type O)',
    optionD: 'White stars (Type A)',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText: 'What is the color and surface temperature range of a G-type star like our Sun?',
    optionA: 'Blue, above 30,000 K',
    optionB: 'Yellow, 6000–5000 K',
    optionC: 'Red, below 3500 K',
    optionD: 'White, 7500–10000 K',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which system is used by astronomers to classify stars that have the same temperature but different sizes (luminosity)?',
    optionA: 'Harvard system',
    optionB: 'Hubble system',
    optionC: 'Morgan–Keenan system',
    optionD: 'Metric system',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText:
      'What is the reason for the binding of stars, planets, cosmic dust, and gas together in a galaxy?',
    optionA: 'Magnetic force',
    optionB: 'Electric force',
    optionC: 'Gravitational force',
    optionD: 'Nuclear force',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText:
      'Who was the American astronomer who first classified galaxies into four types in the 1920s, and on what basis are galaxies named?',
    optionA: 'Edwin Hubble, according to their shapes',
    optionB: 'Galileo Galilei, according to their brightness',
    optionC: 'Isaac Newton, according to their mass',
    optionD: 'Johannes Kepler, according to their speed',
    correctOption: 'A',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which of the following lists the four types of galaxies classified by Edwin Hubble?',
    optionA: 'Spiral, Barred spiral, Elliptical, and Irregular galaxies',
    optionB: 'Rocky, Gaseous, Ice, and Dwarf galaxies',
    optionC: 'Blue, Yellow, Orange, and Red galaxies',
    optionD: 'Inner, Outer, Main, and Kuiper galaxies',
    correctOption: 'A',
  },
  {
    chapterNumber: 5,
    questionText:
      'What is the shape of the Milky Way Galaxy, and approximately how many stars does it contain?',
    optionA: 'Elliptical galaxy, 20 billion stars',
    optionB: 'Barred spiral galaxy, 200 billion stars',
    optionC: 'Irregular galaxy, 50 billion stars',
    optionD: 'Spiral galaxy, 100 billion stars',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'What is a light-year?',
    optionA: 'The time it takes light to travel from the Sun to Earth',
    optionB: 'The distance that light travels in space for one year',
    optionC: 'The brightness of a star in one year',
    optionD: 'The age of the Milky Way Galaxy',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'What type of galaxy is the Large Magellanic Cloud, and how far is it from Earth?',
    optionA: 'Spiral galaxy, 2.5 million light-years away',
    optionB: 'Irregular galaxy, 160,000 light-years away',
    optionC: 'Elliptical galaxy, 30,000 light-years away',
    optionD: 'Barred spiral galaxy, 12 billion light-years away',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which galaxy is the farthest galaxy that can be seen with the naked eye, located 2.5 million light-years from Earth?',
    optionA: 'Milky Way Galaxy',
    optionB: 'Large Magellanic Cloud',
    optionC: 'Andromeda Galaxy',
    optionD: 'Small Magellanic Cloud',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText: 'What is the approximate age of the Solar System?',
    optionA: '12 billion years',
    optionB: '4.6 billion years',
    optionC: '2.5 million years',
    optionD: '150 million years',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'How does the Sun produce light and heat for Earth?',
    optionA: 'Through a nuclear reaction in which hydrogen gas is converted into helium',
    optionB: 'By burning oxygen and carbon',
    optionC: 'By reflecting light from other stars',
    optionD: 'Through volcanic eruptions on its surface',
    correctOption: 'A',
  },
  {
    chapterNumber: 5,
    questionText: 'What are most inner planets (Mercury, Venus, Earth, Mars) composed of?',
    optionA: 'Gas and ice',
    optionB: 'Rock and metal',
    optionC: 'Liquid hydrogen',
    optionD: 'Cosmic dust only',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which planet is the smallest, closest to the Sun, and completes one revolution in 88 Earth days?',
    optionA: 'Mars',
    optionB: 'Venus',
    optionC: 'Mercury',
    optionD: 'Earth',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText:
      "Which planet is the hottest in the Solar System due to its thick, dense atmosphere, takes 225 Earth days to complete one year, and is called Earth's twin?",
    optionA: 'Mercury',
    optionB: 'Venus',
    optionC: 'Mars',
    optionD: 'Jupiter',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'The axis of rotation of Earth is tilted at an angle of 23.4°, which causes the formation of:',
    optionA: 'Day and night',
    optionB: 'The seasons',
    optionC: 'The phenomenon of lunar eclipse',
    optionD: 'The phenomenon of solar eclipse',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      "What is the composition of Earth's atmosphere and Earth's average distance from the Sun?",
    optionA: '78% oxygen, 21% nitrogen; 384,000 km',
    optionB: '21% oxygen, 78% nitrogen, 1% other gases; 150 million km',
    optionC: '50% oxygen, 50% carbon dioxide; 160,000 km',
    optionD: '21% hydrogen, 78% helium; 2.5 million km',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'Why is the same side of the Moon (Luna) always seen from Earth?',
    optionA:
      'Because the speed of its rotation around itself is equal to the speed of its revolution around Earth',
    optionB: 'Because it is the largest body in the sky',
    optionC: 'Because it emits its own light',
    optionD: 'All of them',
    correctOption: 'A',
  },
  {
    chapterNumber: 5,
    questionText: 'Why is Mars called the "Red Planet," and what are the names of its two moons?',
    optionA: 'Because of its hot lava; Triton and Titan',
    optionB: 'Because its soil and rocks contain a large amount of iron oxides; Phobos and Deimos',
    optionC: 'Because of its thick red clouds; Europa and Io',
    optionD: 'Because it is closest to the Sun; Ceres and Eris',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which planet is the largest in the Solar System, completes one revolution in 12 Earth years, and has four large moons known as the Galilean moons?',
    optionA: 'Saturn',
    optionB: 'Jupiter',
    optionC: 'Uranus',
    optionD: 'Neptune',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which planet is considered the "jewel of the Solar System" because of its fascinating ring system and currently has the largest number of moons?',
    optionA: 'Jupiter',
    optionB: 'Saturn (Kaywan)',
    optionC: 'Uranus',
    optionD: 'Neptune',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which planet is the coldest in the Solar System and ranks third in size compared with the other planets?',
    optionA: 'Neptune (fourth in size)',
    optionB: 'Uranus (third in size)',
    optionC: 'Saturn (second in size)',
    optionD: 'Mars (seventh in size)',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which planet is known as the dark blue planet, has the fastest winds in the Solar System, and has a large moon named Triton?',
    optionA: 'Uranus',
    optionB: 'Neptune',
    optionC: 'Saturn',
    optionD: 'Jupiter',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'Where is the Main Belt (Asteroid Belt) located, and what is it composed of?',
    optionA: 'Beyond Neptune; ice and dwarf planets',
    optionB: 'Between the orbits of Mars and Jupiter; rocks and minerals (including Ceres)',
    optionC: 'Between Earth and Mars; gas and dust',
    optionD: "Inside Mercury's orbit; liquid metal",
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'Where is the Kuiper Belt located, and which dwarf planets does it contain?',
    optionA: 'Between Mars and Jupiter; Ceres and Vesta',
    optionB: 'Directly beyond the orbit of Neptune; Eris, Pluto, Makemake, and Haumea',
    optionC: 'Around Saturn; Phobos and Deimos',
    optionD: 'Between Venus and Earth; Triton and Luna',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'What are comets composed of, and why do they form a glowing tail?',
    optionA: "Solid iron; they burn in Earth's atmosphere",
    optionB:
      'Ice and dust; when they come close to the Sun, their ice warms and releases gas and dust',
    optionC: 'Hydrogen and helium; nuclear fusion occurs inside them',
    optionD: 'Rocks and minerals; they reflect moonlight',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText:
      "What happens when small meteoroids reach Earth's atmosphere compared to larger meteoroids?",
    optionA: "Small ones reach Earth's surface, while large ones burn completely",
    optionB:
      "Small ones burn completely and appear as bright glowing lines, while larger ones burn partially and reach Earth's surface",
    optionC: "Both bounce off Earth's atmosphere back into space",
    optionD: 'Both turn into comets',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: 'Which statement below is TRUE according to Chapter Review Five (Page 170)?',
    optionA: 'The temperature of an M-type star is greater than 30,000 K.',
    optionB: 'The shape of galaxies has no relation to their structure.',
    optionC: 'The age of the Solar System is approximately 4.6 billion years.',
    optionD: 'The average distance between the Moon and Earth is 150 million kilometers.',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText:
      'Which matching pair from Question 25 of Chapter Review Five (Page 170) is completely correct?',
    optionA: 'Mars — It has rings',
    optionB: 'Mercury — Its year is 88 Earth days',
    optionC: 'Saturn — It has the moons Phobos and Deimos',
    optionD: 'Venus — It has life on it',
    correctOption: 'B',
  },
  {
    chapterNumber: 5,
    questionText: '[Wzary Question] A natural or artificial body that revolves around a planet:',
    optionA: 'asteroids',
    optionB: 'the sun',
    optionC: 'satellite',
    optionD: 'meteoroid',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText: '[Wzary Question] Which of the following is a planet of the inner solar system?',
    optionA: 'Jupiter',
    optionB: 'Neptune',
    optionC: 'Mercury',
    optionD: 'Uranus',
    correctOption: 'C',
  },
  {
    chapterNumber: 5,
    questionText: '[Wzary Question] A relatively small, rocky body that travels through space:',
    optionA: 'asteroid',
    optionB: 'meteoroid',
    optionC: 'satellite',
    optionD: 'comets',
    correctOption: 'A',
  },
  {
    chapterNumber: 5,
    questionText:
      '[Wzary Question] All of the following are shapes used to classify galaxies EXCEPT:-',
    optionA: 'elliptical',
    optionB: 'spiral',
    optionC: 'irregular',
    optionD: 'triangular',
    correctOption: 'D',
  },
  {
    chapterNumber: 5,
    questionText: '[Wzary Question] Which of the following statements is correct?',
    optionA: 'Blue stars have a higher temperature than red stars.',
    optionB: 'The color of a star depends on its temperature.',
    optionC: 'Astronomers classify stars according to temperature and brightness.',
    optionD: 'All of them are correct',
    correctOption: 'D',
  },
  {
    chapterNumber: 5,
    questionText:
      '[Wzary Question] Which of the following planets is considered an outer solar system?',
    optionA: 'Venus',
    optionB: 'Earth',
    optionC: 'Uranus',
    optionD: 'Mercury',
    correctOption: 'C',
  },
];

export function seedChapter5IfNeeded(): void {
  const alreadySeeded = db
    .prepare("SELECT value FROM app_settings WHERE key = 'seeded_ch5_v1'")
    .get() as { value: string } | undefined;

  if (alreadySeeded?.value === 'true') {
    return;
  }

  const updateChapter = db.prepare(
    `UPDATE chapters SET title = ?, description = ?, updated_at = datetime('now')
     WHERE chapter_number = 5`
  );

  const checkExisting = db.prepare(
    `SELECT id FROM questions WHERE scope = 'chapter' AND chapter_number = ? AND question_text = ?`
  );

  const insertQuestion = db.prepare(
    `INSERT INTO questions (scope, chapter_number, question_text, option_a, option_b, option_c, option_d, correct_option, explanation)
     VALUES ('chapter', ?, ?, ?, ?, ?, ?, ?, '')`
  );

  const tx = db.transaction(() => {
    updateChapter.run(CHAPTER_5_TITLE, CHAPTER_5_DESCRIPTION);

    for (const q of CHAPTER_5_QUESTIONS) {
      const exists = checkExisting.get(q.chapterNumber, q.questionText);
      if (!exists) {
        insertQuestion.run(
          q.chapterNumber,
          q.questionText,
          q.optionA,
          q.optionB,
          q.optionC,
          q.optionD,
          q.correctOption
        );
      }
    }

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('seeded_ch5_v1', 'true')"
    ).run();

    const students = db
      .prepare("SELECT id FROM users WHERE role = 'student'")
      .all() as Array<{ id: number }>;
    const insertNotif = db.prepare(
      `INSERT INTO notifications (user_id, title, body, category, link_tab)
       VALUES (?, ?, ?, 'question', 'multiple-choice')`
    );
    for (const st of students) {
      insertNotif.run(
        st.id,
        'Chapter 5 Questions Published',
        '41 questions for Chapter 5 (Astronomy — Stars, Galaxies & Solar System) are now available.'
      );
    }
  });

  tx();
}
