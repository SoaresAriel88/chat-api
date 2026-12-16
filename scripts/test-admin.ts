import { io } from 'socket.io-client';

const BASE_URL = 'http://localhost:3000';

const ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL ?? 'admin@example.com';
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD ?? '';
const TENANT_SLUG = process.env.TEST_TENANT_SLUG ?? 'empresa-a';

const USER_EMAIL = process.env.TEST_USER_EMAIL ?? 'usertoblack@example.com';
const USER_PASSWORD = process.env.TEST_USER_PASSWORD ?? '';

const COLORS = {
  ok: '\x1b[32m',
  fail: '\x1b[31m',
  info: '\x1b[36m',
  reset: '\x1b[0m',
};

function log(step: string, message: string, ok = true): void {
  const color = ok ? COLORS.ok : COLORS.fail;
  console.log(`${color}[${step}]${COLORS.reset} ${ok ? '✓' : '✗'} ${message}`);
}

function info(message: string): void {
  console.log(`${COLORS.info}> ${message}${COLORS.reset}`);
}

async function login(email: string, password: string): Promise<string> {
  const response = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, tenantSlug: TENANT_SLUG }),
  });

  const body = (await response.json()) as { token?: string; message?: string };

  if (!response.ok || !body.token) {
    throw new Error(
      `Login falhou (${email}): ${body.message ?? response.status}`,
    );
  }

  return body.token;
}

async function apiRequest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await response.json().catch(() => null);

  return { status: response.status, data };
}

async function connectSocket(
  label: string,
  token: string,
): Promise<ReturnType<typeof io>> {
  return new Promise((resolve, reject) => {
    const socket = io(BASE_URL, {
      transports: ['websocket'],
      auth: { token },
    });

    const timeout = setTimeout(() => {
      reject(new Error(`Socket ${label} não conectou em 5s`));
    }, 5000);

    socket.on('connect', () => {
      clearTimeout(timeout);
      resolve(socket);
    });

    socket.on('connect_error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`Socket ${label} erro de conexão: ${error.message}`));
    });
  });
}

function waitDisconnect(
  socket: ReturnType<typeof io>,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timeout esperando disconnect'));
    }, timeoutMs);

    socket.once('disconnect', (reason) => {
      clearTimeout(timeout);
      resolve(reason);
    });
  });
}

function ack(
  socket: ReturnType<typeof io>,
  event: string,
  payload: unknown,
  timeoutMs: number,
): Promise<{ success: boolean; message: string; data?: any }> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout esperando ack de "${event}"`));
    }, timeoutMs);

    socket.emit(event, payload, (response: any) => {
      clearTimeout(timeout);
      resolve(response);
    });
  });
}

async function main(): Promise<void> {
  console.log('\n=== TESTE INTEGRADO ADMIN/BLACKLIST/ONLINE/EXCLUSÃO ===\n');

  if (!ADMIN_PASSWORD || !USER_PASSWORD) {
    console.error(
      'Defina as senhas: $env:TEST_ADMIN_PASSWORD="..." ; $env:TEST_USER_PASSWORD="..."',
    );
    process.exit(1);
  }

  info('Fazendo login do admin e do usuário comum...');

  const adminToken = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
  const userToken = await login(USER_EMAIL, USER_PASSWORD);

  log('LOGIN', 'admin e usuário autenticados');
  log('LOGIN', 'tokens obtidos');

  info('Abrindo 2 conexões socket (admin e usuário)...');

  const adminSocket = await connectSocket('admin', adminToken);
  const userSocket = await connectSocket('comum', userToken);

  log('SOCKET', `admin conectado (${adminSocket.id})`);
  log('SOCKET', `usuário conectado (${userSocket.id})`);

  info('Consultando GET /users para validar status online...');

  const usersResult = (await apiRequest('GET', '/users', adminToken)) as {
    status: number;
    data: Array<{ email: string; status: string }>;
  };

  if (usersResult.status !== 200) {
    log('ONLINE', `GET /users falhou (${usersResult.status})`, false);
  } else {
    const adminOnline = usersResult.data.find((u) => u.email === ADMIN_EMAIL);
    const userOnline = usersResult.data.find((u) => u.email === USER_EMAIL);

    log(
      'ONLINE',
      `admin status: ${adminOnline?.status ?? 'não encontrado'}`,
      adminOnline?.status === 'online',
    );
    log(
      'ONLINE',
      `usuario status: ${userOnline?.status ?? 'não encontrado'}`,
      userOnline?.status === 'online',
    );
  }

  info('Criando conversa de teste e enviando mensagens...');

  const createResult = (await apiRequest('POST', '/conversations', adminToken, {
    name: `teste-exclusao-${Date.now()}`,
  })) as { status: number; data: { id: string } };

  if (createResult.status >= 300 || !createResult.data?.id) {
    log('MENSAGEM', 'não foi possível criar a conversa', false);
    console.dir(createResult, { depth: 4 });
  } else {
    const conversationId = createResult.data.id;
    log('MENSAGEM', `conversa criada: ${conversationId}`);

    await ack(adminSocket, 'chat:join_room', { room: conversationId }, 5000);
    await ack(userSocket, 'chat:join_room', { room: conversationId }, 5000);
    log('MENSAGEM', 'admin e usuário entraram na sala');

    const sendResult = await ack(
      userSocket,
      'chat:send_message',
      { room: conversationId, content: 'mensagem do usuário comum' },
      5000,
    );

    const userMessageId = sendResult?.data?.id as string | undefined;

    if (!userMessageId) {
      log('MENSAGEM', 'não capturou id da mensagem do usuário', false);
      console.dir(sendResult, { depth: 4 });
    } else {
      log('MENSAGEM', `usuário enviou mensagem ${userMessageId}`);

      const sendAdminResult = await ack(
        adminSocket,
        'chat:send_message',
        { room: conversationId, content: 'mensagem do admin' },
        5000,
      );
      const adminMessageId = sendAdminResult?.data?.id as string | undefined;
      log('MENSAGEM', `admin enviou mensagem ${adminMessageId ?? '?'}`);

      const userDeleteAdmin = await ack(
        userSocket,
        'chat:delete_message',
        { messageId: adminMessageId },
        5000,
      );
      const expectedFail = userDeleteAdmin?.success === false;
      log(
        'DELETE',
        `usuário tenta apagar mensagem do admin -> sucesso=${userDeleteAdmin?.success} (${userDeleteAdmin?.message})`,
        expectedFail,
      );

      const adminDeleteUser = await ack(
        adminSocket,
        'chat:delete_message',
        { messageId: userMessageId },
        5000,
      );
      log(
        'DELETE',
        `admin apaga mensagem do usuário -> sucesso=${adminDeleteUser?.success}`,
        adminDeleteUser?.success === true,
      );
    }
  }

  info('Banindo usuário comum e esperando disconnect do socket...');

  const userInfo = (await apiRequest('GET', '/users', adminToken)) as {
    data: Array<{ id: string; email: string }>;
  };
  const targetUser = userInfo.data.find((u) => u.email === USER_EMAIL);

  if (!targetUser?.id) {
    log('BAN', 'usuário comum não encontrado para banir', false);
  } else {
    const disconnectPromise = waitDisconnect(userSocket, 5000);

    const banResult = (await apiRequest('POST', '/blacklist/ban', adminToken, {
      userId: targetUser.id,
    })) as { status: number };

    if (banResult.status >= 300) {
      log('BAN', `POST /blacklist/ban falhou (${banResult.status})`, false);
    } else {
      log('BAN', 'POST /blacklist/ban retornou sucesso');

      try {
        const reason = await disconnectPromise;
        log('BAN', `socket do usuário desconectado com razão: ${reason}`);
      } catch {
        log('BAN', 'socket do usuário NÃO foi desconectado', false);
      }
    }
    const unbanResult = (await apiRequest(
      'DELETE',
      `/blacklist/${targetUser.id}`,
      adminToken,
    )) as { status: number };
    log(
      'BAN',
      `desbanir retornou status ${unbanResult.status}`,
      unbanResult.status < 300,
    );
  }

  adminSocket.disconnect();
  userSocket.disconnect();

  console.log('\n=== FIM DOS TESTES ===\n');
  process.exit(0);
}

main().catch((error) => {
  console.error('\nERRO FATAL NO SCRIPT:', error);
  process.exit(1);
});
