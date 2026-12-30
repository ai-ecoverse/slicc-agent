const GONE = 1_000_000;

function defineIndex(database, covers = '') {
  database.exec('PRAGMA writable_schema = ON');
  database.exec(
    `UPDATE sqlite_master SET sql = 'CREATE INDEX tasks_by_status ON tasks (status, id)${covers}' WHERE name = 'tasks_by_status'`
  );
  database.exec('PRAGMA writable_schema = RESET');
}

function unindexed(database, work) {
  defineIndex(database, ' WHERE id < 0');
  work();
  defineIndex(database);
}

export function indexGoneRow(database) {
  database.exec(`INSERT INTO tasks VALUES (${GONE}, 1, 'pi.generate', 'pending', 0, 0, '{}')`);
  unindexed(database, () => database.exec(`DELETE FROM tasks WHERE id = ${GONE}`));
}

export function forgetRunningTasks(database) {
  const tasks = database.selectArrays("SELECT * FROM tasks WHERE status = 'running'");
  database.exec("DELETE FROM tasks WHERE status = 'running'");
  unindexed(database, () => {
    for (const task of tasks)
      database.exec({ sql: 'INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)', bind: task });
  });
  return tasks.length;
}
