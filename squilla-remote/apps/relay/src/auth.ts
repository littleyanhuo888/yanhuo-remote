import crypto from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { secrets } from "./env";

const secretKey = new TextEncoder().encode(secrets.jwtSecret);

export function hashPassword(password: string): string {
	const salt = crypto.randomBytes(16).toString("hex");
	const hash = crypto.scryptSync(password, salt, 64).toString("hex");
	return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
	const [salt, hash] = stored.split(":");
	if (!salt || !hash) return false;
	const actual = crypto.scryptSync(password, salt, 64);
	const expected = Buffer.from(hash, "hex");
	return (
		actual.length === expected.length &&
		crypto.timingSafeEqual(actual, expected)
	);
}

export async function signUserJwt(user: {
	id: string;
	name: string;
}): Promise<string> {
	return new SignJWT({ name: user.name })
		.setProtectedHeader({ alg: "HS256" })
		.setSubject(user.id)
		.setIssuedAt()
		.setExpirationTime("12h")
		.sign(secretKey);
}

export async function verifyUserJwt(
	token: string,
): Promise<{ sub: string; name: string } | null> {
	try {
		const { payload } = await jwtVerify(token, secretKey);
		if (typeof payload.sub !== "string" || typeof payload.name !== "string") {
			return null;
		}
		return { sub: payload.sub, name: payload.name };
	} catch {
		return null;
	}
}

export function sha256Hex(input: string): string {
	return crypto.createHash("sha256").update(input).digest("hex");
}
