import express from 'express';
import { createServer as createViteServer } from 'vite';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = (msg: string) => {
  console.log(msg);
};

let ai: any;
try {
  ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || 'dummy' });
} catch (e) {
  console.error('Failed to initialize GoogleGenAI:', e);
}

// 使用用户指定的数据库文件名
const dbPath = path.resolve(process.cwd(), 'quiz.db');
console.log(`Database path: ${dbPath}`);
const db = new Database(dbPath);

// Initialize Database Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS units (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    unit_id INTEGER,
    chapter TEXT,
    type TEXT,
    content TEXT,
    correct_answer TEXT,
    FOREIGN KEY(unit_id) REFERENCES units(id)
  );

  CREATE TABLE IF NOT EXISTS options (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question_id INTEGER,
    label TEXT,
    text TEXT,
    is_correct BOOLEAN,
    analysis TEXT,
    FOREIGN KEY(question_id) REFERENCES questions(id)
  );
`);

// 检查 questions 表是否有 unit_id 列，如果没有则添加（防止旧数据库导致的问题）
try {
  const tableInfo = db.prepare("PRAGMA table_info(questions)").all() as any[];
  const hasUnitId = tableInfo.some(column => column.name === 'unit_id');
  if (!hasUnitId && tableInfo.length > 0) {
    console.log('检测到 questions 表缺少 unit_id 列，正在修复...');
    db.exec("ALTER TABLE questions ADD COLUMN unit_id INTEGER REFERENCES units(id)");
  }
} catch (e) {
  console.error('检查表结构时出错:', e);
}

// Function to import JSON data
function importQuizData() {
  const jsonPath = path.join(process.cwd(), 'quiz.json');
  
  if (!fs.existsSync(jsonPath)) {
    log('未发现 quiz.json 文件，跳过自动导入。');
    return;
  }

  try {
    const stats = fs.statSync(jsonPath);
    log(`正在读取 quiz.json (大小: ${(stats.size / 1024 / 1024).toFixed(2)} MB)...`);
    
    const rawData = fs.readFileSync(jsonPath, 'utf-8');
    const quizData = JSON.parse(rawData);
    const questionsArray = Array.isArray(quizData) ? quizData : [quizData];

    const dbQuestionCount = (db.prepare('SELECT count(*) as count FROM questions').get() as any).count;
    const placeholderCount = (db.prepare("SELECT count(*) as count FROM options WHERE text LIKE '%等待 AI 生成%'").get() as any).count;
    
    // 如果题目数不匹配，或者存在大量占位符（说明之前导入不完整），则重新导入
    if (dbQuestionCount !== questionsArray.length || placeholderCount > 0) {
      log(`触发重新导入 (原因: ${dbQuestionCount !== questionsArray.length ? '数量不匹配' : '发现占位符'})...`);
      
      db.transaction(() => {
        db.prepare('DELETE FROM options').run();
        db.prepare('DELETE FROM questions').run();
        db.prepare('DELETE FROM units').run(); // 👈 清空旧单元，准备动态生成

        const insertUnit = db.prepare('INSERT INTO units (title) VALUES (?)');
        const getUnitByTitle = db.prepare('SELECT id FROM units WHERE title = ?');
        const insertQuestion = db.prepare('INSERT INTO questions (unit_id, chapter, type, content, correct_answer) VALUES (?, ?, ?, ?, ?)');
        const insertOption = db.prepare('INSERT INTO options (question_id, label, text, is_correct, analysis) VALUES (?, ?, ?, ?, ?)');

        for (const q of questionsArray) {
          const correctAnswer = q.correctAnswer || q.correct_answer;
          let content = q.content;

          // 1. 动态处理单元 (Unit)
          let unitId = 1;
          const unitTitle = q.unit || "未分类单元";
          let unitRecord = getUnitByTitle.get(unitTitle) as any;
          if (!unitRecord) {
            const res = insertUnit.run(unitTitle);
            unitId = res.lastInsertRowid as number;
          } else {
            unitId = unitRecord.id;
          }

          // 2. 插入题目 (带上 Chapter)
          const chapterTitle = q.chapter || "";
          const result = insertQuestion.run(unitId, chapterTitle, q.type, content, correctAnswer);
          const questionId = result.lastInsertRowid;

          // 3. 插入选项
          if (q.options && Array.isArray(q.options)) {
            q.options.forEach((opt: any) => {
              insertOption.run(questionId, opt.label, opt.text, opt.isCorrect ? 1 : 0, opt.analysis);
            });
          }
        }
      })();
      log('导入完成！');
    } else {
      log(`数据库题目数已匹配 JSON，跳过导入。`);
    }
  } catch (err: any) {
    log(`导入 quiz.json 出错: ${err.message}`);
    if (err.stack) log(err.stack);
  }
}

// Seed default units if still empty
const unitCount = db.prepare('SELECT count(*) as count FROM units').get() as { count: number };
if (unitCount.count === 0) {
  const unitsData = [
    { id: 1, title: "第一单元 基础知识" },
    { id: 2, title: "第二单元 相关专业知识" },
    { id: 3, title: "第三单元 专业知识" },
    { id: 4, title: "第四单元 专业实践能力" }
  ];
  const insertUnit = db.prepare('INSERT INTO units (id, title) VALUES (?, ?)');
  unitsData.forEach(u => insertUnit.run(u.id, u.title));
}

async function startServer() {
  log('Starting server...');
  
  // 执行导入
  try {
    importQuizData();
  } catch (e: any) {
    log(`Import failed: ${e.message}`);
  }

  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API Routes
  app.get('/api/units', (req, res) => {
    try {
      log('API: Fetching units');
      const units = db.prepare('SELECT * FROM units').all();
      log(`API: Found ${units.length} units`);
      res.json(units);
    } catch (err: any) {
      log(`API ERROR (units): ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/debug/stats', (req, res) => {
    try {
      const questionCount = (db.prepare('SELECT count(*) as count FROM questions').get() as any).count;
      const unitCount = (db.prepare('SELECT count(*) as count FROM units').get() as any).count;
      const optionCount = (db.prepare('SELECT count(*) as count FROM options').get() as any).count;
      const sampleQuestion = db.prepare('SELECT * FROM questions LIMIT 1').get();
      
      res.json({
        questionCount,
        unitCount,
        optionCount,
        sampleQuestion,
        cwd: process.cwd(),
        jsonExists: fs.existsSync(path.join(process.cwd(), 'quiz.json'))
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/units/:id/questions', (req, res) => {
    const unitId = req.params.id;

    try {
      log(`API: Fetching questions for unit ${unitId}`);
      const questions = db.prepare('SELECT * FROM questions WHERE unit_id = ? LIMIT 100').all(unitId) as any[];
      log(`API: Found ${questions.length} questions for unit ${unitId}`);
      
      const fullQuestions = questions.map(q => {
        const options = db.prepare('SELECT label, text, is_correct as isCorrect, analysis FROM options WHERE question_id = ?').all(q.id);
        return {
          id: q.id,
          type: q.type,
          chapter: q.chapter,
          content: q.content,
          correctAnswer: q.correct_answer,
          options: options.map((opt: any) => ({
            ...opt,
            isCorrect: !!opt.isCorrect
          }))
        };
      });

      if (fullQuestions.length > 0) {
        log(`API: Sample question 0 options count: ${fullQuestions[0].options.length}`);
      }

      res.json(fullQuestions);
    } catch (err: any) {
      log(`API ERROR: ${err.message}`);
      res.status(500).json({ error: 'Failed to fetch questions', details: err.message });
    }
  });

  app.post('/api/questions/:id/generate', async (req, res) => {
    const questionId = req.params.id;
    const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as any;
    
    if (!question) {
      return res.status(404).json({ error: 'Question not found' });
    }

    try {
      // 动态初始化 AI 实例以确保获取最新的 Key
      const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
      if (!apiKey) {
        throw new Error('API Key is missing in environment');
      }
      const aiInstance = new GoogleGenAI({ apiKey });

      const prompt = `你是一个医学考试专家。请为以下题目生成 5 个选项（A, B, C, D, E）和详细的知识点解析。
      题目类型: ${question.type}
      题目内容: ${question.content}
      正确答案: ${question.correct_answer}
      
      请返回 JSON 格式，包含 options 数组，每个对象有 label, text, isCorrect, analysis 字段。`;

      const response = await aiInstance.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              options: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    text: { type: Type.STRING },
                    isCorrect: { type: Type.BOOLEAN },
                    analysis: { type: Type.STRING }
                  },
                  required: ["label", "text", "isCorrect", "analysis"]
                }
              }
            }
          }
        }
      });

      const result = JSON.parse(response.text || '{}');
      const options = Array.isArray(result.options) ? result.options : [];
      
      if (options.length === 0) {
        throw new Error('AI returned empty options');
      }

      // 更新数据库
      db.prepare('DELETE FROM options WHERE question_id = ?').run(questionId);
      const insertOption = db.prepare('INSERT INTO options (question_id, label, text, is_correct, analysis) VALUES (?, ?, ?, ?, ?)');
      
      options.forEach((opt: any) => {
        insertOption.run(questionId, opt.label, opt.text, opt.isCorrect ? 1 : 0, opt.analysis);
      });

      res.json(options);
    } catch (err: any) {
      console.error('AI Generation failed:', err.message || err);
      res.status(500).json({ error: err.message || 'AI Generation failed' });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.join(__dirname, 'dist', 'index.html'));
    });
  }

  log(`Server is about to listen on port ${PORT}`);
  app.listen(PORT, '0.0.0.0', () => {
    log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
