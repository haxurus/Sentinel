-- Discord Linked Roles: users who connected Sentinel, with an encrypted
-- refresh token used to keep their plan_level in line with their purchases.
CREATE TABLE "LinkedRoleConnection" (
    "userId" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "planLevel" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LinkedRoleConnection_pkey" PRIMARY KEY ("userId")
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sentinel_api') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "LinkedRoleConnection" TO sentinel_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sentinel_bot') THEN
    REVOKE ALL ON TABLE "LinkedRoleConnection" FROM sentinel_bot;
  END IF;
END
$$;
