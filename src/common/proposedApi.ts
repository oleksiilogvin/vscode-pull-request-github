/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export function isProposedApiUnavailable(error: unknown): boolean {
	return error instanceof Error && error.message.includes('CANNOT use API proposal');
}
