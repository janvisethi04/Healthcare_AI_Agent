from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_env: str = "development"
    # Supabase Transaction Pooler URL (port 6543) or Direct URL (port 5432)
    database_url: str = "postgresql://postgres.[PROJECT-REF]:[PASSWORD]@aws-0-ap-south-1.pooler.supabase.com:6543/postgres"

    waba_verify_token: str = "change_me_verify_token"
    waba_app_secret: str = "change_me_app_secret"
    waba_access_token: str = ""

    gemini_api_key: str = ""
    debounce_seconds: int = 3

    model_config = SettingsConfigDict(env_file=(".env", "../.env"), extra="ignore")


settings = Settings()
