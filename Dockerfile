FROM nginx:alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY web/ /usr/share/nginx/html/
COPY sample/ /usr/share/nginx/html/sample/

EXPOSE 80
