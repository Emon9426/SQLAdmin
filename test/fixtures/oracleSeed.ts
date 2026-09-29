/**
 * Oracle 实库测试种子：与 Mock 驱动 HR 示例库完全对齐（src/driver/mockDriver.ts 的 seed()）。
 * 由 test/integration/oracle.test.ts 在 before 钩子中逐条执行（oracledb thin 模式，无需客户端）。
 * 语句不带结尾分号（node-oracledb 逐条 execute，ORACLE 不接受多余分号）。
 * 注意：UPDATE_JOB_HISTORY 触发器引用 JOB_HISTORY 表，必须先建表再建触发器；
 *       触发器体内的 :old/:new 会被 OCI 误判为绑定变量，故用 EXECUTE IMMEDIATE 动态 SQL 包装。
 */

/** 以 SYSTEM 执行：重建 HR 用户（若不存在，DROP 的 ORA-01918 由调用方忽略） */
export function sysCreateUserSql(user: string, password: string): string {
  return `CREATE USER ${user} IDENTIFIED BY "${password}" DEFAULT TABLESPACE USERS QUOTA UNLIMITED ON USERS`;
}

export const SYS_GRANTS = 'GRANT CONNECT, RESOURCE, CREATE VIEW, CREATE SYNONYM TO SQLADMIN_IT';

/** 按目标用户名渲染授权（种子 SQL 本身无 schema 前缀，落在执行者 schema） */
export function sysGrantsSql(user: string): string {
  return `GRANT CONNECT, RESOURCE, CREATE VIEW, CREATE SYNONYM TO ${user}`;
}

/** 以 HR 执行：表 + 数据 + 代码对象（列结构/行数据与 Mock 一一对应） */
export const HR_SEED: string[] = [
  // ---- 表 ----
  `CREATE TABLE EMPLOYEES (
  EMPLOYEE_ID NUMBER(6,0) NOT NULL,
  FIRST_NAME VARCHAR2(20),
  LAST_NAME VARCHAR2(25) NOT NULL,
  EMAIL VARCHAR2(25) NOT NULL,
  HIRE_DATE DATE NOT NULL,
  JOB_ID VARCHAR2(10) NOT NULL,
  SALARY NUMBER(8,2),
  COMMISSION_PCT NUMBER(2,2),
  DEPARTMENT_ID NUMBER(4,0),
  CONSTRAINT PK_EMPLOYEES PRIMARY KEY (EMPLOYEE_ID)
)`,
  `CREATE TABLE DEPARTMENTS (
  DEPARTMENT_ID NUMBER(4,0) NOT NULL,
  DEPARTMENT_NAME VARCHAR2(30) NOT NULL,
  MANAGER_ID NUMBER(6,0),
  LOCATION_ID NUMBER(4,0),
  CONSTRAINT PK_DEPARTMENTS PRIMARY KEY (DEPARTMENT_ID)
)`,
  `CREATE TABLE JOB_HISTORY (
  EMPLOYEE_ID NUMBER(6,0),
  START_DATE DATE,
  JOB_ID VARCHAR2(10)
)`,
  'COMMENT ON COLUMN EMPLOYEES.EMPLOYEE_ID IS \'主键，员工编号\'',
  'COMMENT ON COLUMN EMPLOYEES.SALARY IS \'月薪\'',

  // ---- 数据：14 名员工 / 6 个部门（与 Mock 相同）----
  `INSERT INTO EMPLOYEES (EMPLOYEE_ID, FIRST_NAME, LAST_NAME, EMAIL, HIRE_DATE, JOB_ID, SALARY, COMMISSION_PCT, DEPARTMENT_ID) VALUES
  (100, 'Steven', 'King', 'SKING', TO_DATE('2003-06-17','YYYY-MM-DD'), 'AD_PRES', 24000, NULL, 90),
  (101, 'Neena', 'Kochhar', 'NKOCHHAR', TO_DATE('2005-09-21','YYYY-MM-DD'), 'AD_VP', 17000, NULL, 90),
  (102, 'Lex', 'De Haan', 'LDEHAAN', TO_DATE('2001-01-13','YYYY-MM-DD'), 'AD_VP', 17000, NULL, 90),
  (103, 'Alexander', 'Hunold', 'AHUNOLD', TO_DATE('2006-01-03','YYYY-MM-DD'), 'IT_PROG', 9000, NULL, 60),
  (104, 'Bruce', 'Ernst', 'BERNST', TO_DATE('2007-05-21','YYYY-MM-DD'), 'IT_PROG', 6000, NULL, 60),
  (105, 'David', 'Austin', 'DAUSTIN', TO_DATE('2005-06-25','YYYY-MM-DD'), 'IT_PROG', 4800, NULL, 60),
  (107, 'Diana', 'Lorentz', 'DLORENTZ', TO_DATE('2007-02-07','YYYY-MM-DD'), 'IT_PROG', 4200, NULL, 60),
  (124, 'Kevin', 'Mourgos', 'KMOURGOS', TO_DATE('2007-11-16','YYYY-MM-DD'), 'ST_MAN', 5800, NULL, 50),
  (141, 'Trenna', 'Rajs', 'TRAJS', TO_DATE('2003-04-10','YYYY-MM-DD'), 'ST_CLERK', 3500, NULL, 50),
  (142, 'Curtis', 'Davies', 'CDAVIES', TO_DATE('2005-01-29','YYYY-MM-DD'), 'ST_CLERK', 3100, NULL, 50),
  (143, 'Randall', 'Matos', 'RMATOS', TO_DATE('2006-03-15','YYYY-MM-DD'), 'ST_CLERK', 2600, NULL, 50),
  (201, 'Michael', 'Hartstein', 'MHARTSTE', TO_DATE('2004-02-17','YYYY-MM-DD'), 'MK_MAN', 13000, NULL, 20),
  (205, 'Shelley', 'Higgins', 'SHIGGINS', TO_DATE('2002-06-07','YYYY-MM-DD'), 'AC_MGR', 12008, NULL, 110),
  (206, 'William', 'Gietz', 'WGIETZ', TO_DATE('2007-06-07','YYYY-MM-DD'), 'AC_ACCOUNT', 8300, NULL, 110)`,
  `INSERT INTO DEPARTMENTS (DEPARTMENT_ID, DEPARTMENT_NAME, MANAGER_ID, LOCATION_ID) VALUES
  (10, 'Administration', 200, 1700),
  (20, 'Marketing', 201, 1800),
  (50, 'Shipping', 124, 1500),
  (60, 'IT', 103, 1400),
  (90, 'Executive', 100, 1700),
  (110, 'Accounting', 205, 1700)`,

  // ---- 代码对象（与 Mock 的 9 个对象一致）----
  `CREATE OR REPLACE VIEW EMP_DETAILS_VIEW AS
  SELECT e.employee_id, e.last_name, d.department_name
    FROM employees e JOIN departments d ON d.department_id = e.department_id`,
  `CREATE OR REPLACE PROCEDURE ADD_JOB_HISTORY (
  p_emp_id IN NUMBER,
  p_start_date IN DATE,
  p_job_id IN VARCHAR2
) AS
BEGIN
  INSERT INTO job_history (employee_id, start_date, job_id)
  VALUES (p_emp_id, p_start_date, p_job_id);
END ADD_JOB_HISTORY;`,
  `CREATE OR REPLACE PROCEDURE SECURE_DML AS
BEGIN
  IF TO_CHAR (SYSDATE, 'HH24:MI') NOT BETWEEN '08:00' AND '18:00'
    OR TO_CHAR (SYSDATE, 'DY') IN ('SAT', 'SUN') THEN
    RAISE_APPLICATION_ERROR (-20205,
      'You may only make changes during normal office hours');
  END IF;
END SECURE_DML;`,
  `CREATE OR REPLACE PACKAGE EMP_PKG AS
  FUNCTION total_salary(p_dept_id NUMBER) RETURN NUMBER;
END EMP_PKG;`,
  `CREATE OR REPLACE PACKAGE BODY EMP_PKG AS
  FUNCTION total_salary(p_dept_id NUMBER) RETURN NUMBER IS
    v_total NUMBER := 0;
  BEGIN
    SELECT SUM(salary) INTO v_total FROM employees WHERE department_id = p_dept_id;
    RETURN v_total;
  END;
END EMP_PKG;`,
  `CREATE OR REPLACE FUNCTION GET_SALARY (p_empno NUMBER) RETURN NUMBER AS
  v_sal NUMBER;
BEGIN
  SELECT salary INTO v_sal FROM employees WHERE employee_id = p_empno;
  RETURN v_sal;
END GET_SALARY;`,
  // :old/:new 会同时被 OCI 与 node-oracledb thin 的绑定扫描误判（ORA-01008 / PLS-00103），
  // 改用动态 SQL + CHR(58) 拼出冒号，源文本中不出现 :bind 形态
  `BEGIN EXECUTE IMMEDIATE 'CREATE OR REPLACE TRIGGER UPDATE_JOB_HISTORY AFTER UPDATE OF job_id ON employees FOR EACH ROW BEGIN INSERT INTO job_history VALUES (' || CHR(58) || 'old.employee_id, ' || CHR(58) || 'old.hire_date, ' || CHR(58) || 'old.job_id); END;'; END;`,
  'CREATE INDEX IX_EMPLOYEES_DEPT ON EMPLOYEES (DEPARTMENT_ID)',
  'CREATE SEQUENCE SEQ_EMPLOYEES START WITH 207 INCREMENT BY 1 NOCACHE',
  'CREATE OR REPLACE SYNONYM EMP FOR SQLADMIN_IT.EMPLOYEES',
  `CREATE OR REPLACE TYPE T_ADDRESS AS OBJECT (
  street VARCHAR2(40),
  city VARCHAR2(30),
  MEMBER FUNCTION full_address RETURN VARCHAR2
)`,
  `CREATE OR REPLACE TYPE BODY T_ADDRESS AS
  MEMBER FUNCTION full_address RETURN VARCHAR2 IS
  BEGIN
    RETURN street || ', ' || city;
  END;
END;`,
];
