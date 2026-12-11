const mysql = require("mysql2/promise");
const { BufferJSON, initAuthCreds, proto } = require("@whiskeysockets/baileys");

/**
 * Baileys AuthenticationState backed by MySQL (`wa_auth_sessions` table).
 * Keeps WhatsApp session persistent across free PaaS restarts (Render / Koyeb)
 * so you NEVER have to re-scan the QR code after a container restart.
 */
async function useMySQLAuthState(mysqlUrl, sessionPrefix = "default") {
  const pool = mysql.createPool({
    uri: mysqlUrl,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
    enableKeepAlive: true,
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_auth_sessions (
      session_key VARCHAR(191) NOT NULL PRIMARY KEY,
      session_value LONGTEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const makeKey = (name) => `${sessionPrefix}:${name}`.slice(0, 191);

  const readData = async (name) => {
    const [rows] = await pool.query(
      "SELECT session_value FROM wa_auth_sessions WHERE session_key = ? LIMIT 1",
      [makeKey(name)]
    );
    if (!rows || rows.length === 0) return null;
    try {
      return JSON.parse(rows[0].session_value, BufferJSON.reviver);
    } catch {
      return null;
    }
  };

  const writeData = async (name, data) => {
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO wa_auth_sessions (session_key, session_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE session_value = VALUES(session_value)`,
      [makeKey(name), serialized]
    );
  };

  const removeData = async (name) => {
    await pool.query("DELETE FROM wa_auth_sessions WHERE session_key = ?", [makeKey(name)]);
  };

  const clearAll = async () => {
    await pool.query("DELETE FROM wa_auth_sessions WHERE session_key LIKE ?", [`${sessionPrefix}:%`]);
  };

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const keyName = `${category}-${id}`;
              if (value) {
                tasks.push(writeData(keyName, value));
              } else {
                tasks.push(removeData(keyName));
              }
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData("creds", creds);
    },
    clearAll,
    close: async () => {
      await pool.end();
    },
  };
}

module.exports = { useMySQLAuthState };
