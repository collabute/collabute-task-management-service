import { BadRequestException } from '@nestjs/common';

export const LINEAR_RECONNECT_REQUIRED_CODE = 'LINEAR_RECONNECT_REQUIRED';

export function isLinearReconnectRequiredError(error: unknown): boolean {
  if (!(error instanceof BadRequestException)) {
    return false;
  }

  const response = error.getResponse();
  if (typeof response === 'string') {
    return response.includes(LINEAR_RECONNECT_REQUIRED_CODE);
  }

  if (!response || typeof response !== 'object') {
    return false;
  }

  const code =
    ('code' in response && typeof response.code === 'string' ? response.code : undefined) ??
    ('message' in response &&
    response.message &&
    typeof response.message === 'object' &&
    'code' in response.message &&
    typeof response.message.code === 'string'
      ? response.message.code
      : undefined);

  return code === LINEAR_RECONNECT_REQUIRED_CODE;
}
