import Database from 'better-sqlite3';
import path from 'path';

const dbPath = path.resolve(process.cwd(), 'quiz.db');
const db = new Database(dbPath);

const questionCount = db.prepare('SELECT count(*) as count FROM questions').get().count;
const unitCount = db.prepare('SELECT count(*) as count FROM units').get().count;
const optionCount = db.prepare('SELECT count(*) as count FROM options').get().count;

const units = db.prepare('SELECT * FROM units').all();
console.log('Units Table:', units);

const unitDistribution = db.prepare('SELECT unit_id, count(*) as count FROM questions GROUP BY unit_id').all();

console.log(`Units: ${unitCount}`);
console.log(`Questions: ${questionCount}`);
console.log(`Options: ${optionCount}`);
console.log('Unit Distribution:', unitDistribution);

const sample = db.prepare('SELECT * FROM questions LIMIT 1').get();
if (sample) {
  const options = db.prepare('SELECT * FROM options WHERE question_id = ?').all(sample.id);
  console.log('Sample Question:', sample);
  console.log('Sample Options:', options);
}
